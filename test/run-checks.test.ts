import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runChecks } from "../src/tools/run-checks.js";
import {
  buildPowerShellUtf8Command,
  buildWindowsCmdBatchScript,
  buildWindowsPowerShellArgs,
  decodeProcessOutput,
  encodePowerShellCommand,
  execBinaryAsync,
  extractExplicitWindowsPowerShellInvocation,
  formatPowerShellCommand,
  hasEmbeddedNewline,
  hasNewlineInsideQuotes,
  mergeWindowsPowerShellFlags,
  needsPowerShellOnWindows,
  parseDirectMultilineCommand,
  parseExplicitMultilinePowerShell,
  parseWindowsCodePage,
  planWindowsShellRoute,
  resetWindowsShellCache,
  resolveExplicitWindowsPowerShellExecPath,
  resolveWindowsPowerShell,
  unwrapTrivialWindowsPowerShellCommand,
  withNonInteractiveGitEnv,
  wrapMultilinePowerShellFailFast,
} from "../src/utils/exec-utils.js";
import {
  fitSectionsToByteBudget,
  sliceSafeCharsTail,
  sliceUtf8BytesTail,
  truncateHeadTailWithByteNotice,
  truncateHeadTailWithNotice,
  truncateWithByteNotice,
  truncateWithNotice,
} from "../src/utils/output-filter.js";

describe("run_checks", () => {
  const nodeBin = JSON.stringify(process.execPath);

  it("executes multiple commands concurrently and compacts passing output", async () => {
    const start = Date.now();
    const res = await runChecks({
      concurrency: 3,
      outputMode: "compact",
      commands: [
        {
          name: "c1",
          command: `${nodeBin} -e "setTimeout(() => console.log('line1\\nline2\\nAll 10 tests passed'), 180)"`,
        },
        {
          name: "c2",
          command: `${nodeBin} -e "setTimeout(() => console.log('Build done in 0.2s'), 180)"`,
        },
        {
          name: "c3",
          command: `${nodeBin} -e "setTimeout(() => console.log('0 errors'), 180)"`,
        },
      ],
    });
    const elapsed = Date.now() - start;

    assert.equal(res.isError, false);
    assert.match(res.text, /Checks: 3\/3 passed/);
    assert.match(res.text, /\[PASS \d+ms\] c1/);
    assert.match(res.text, /All 10 tests passed/);
    // Should clearly execute concurrently rather than 3 * 180ms = 540ms+ serially
    assert.ok(elapsed < 480, `Expected concurrent execution <480ms, got ${elapsed}ms`);
  });

  it("extracts error lines on failure and strips ANSI escape codes", async () => {
    const script = [
      "for (let i = 0; i < 40; i++) console.log('info step ' + i);",
      "console.error('\\x1b[31mError: TS2322 type mismatch at src/a.ts:12\\x1b[0m');",
      "console.log('progress 10%\\rprogress 100%');",
      "process.exitCode = 2;",
    ].join(" ");

    const res = await runChecks({
      outputMode: "compact",
      commands: [{ name: "typecheck", command: `${nodeBin} -e "${script}"` }],
    });

    assert.equal(res.isError, false);
    assert.match(res.text, /Checks: 0\/1 passed, 1 failed/);
    assert.match(res.text, /FAIL \(exit 2\)/);
    assert.match(res.text, /Error: TS2322 type mismatch/);
    assert.doesNotMatch(res.text, /\x1b\[31m/);
    assert.match(res.text, /progress 100%/);
  });

  it("enforces command timeouts cleanly", async () => {
    const res = await runChecks({
      timeoutSec: 1,
      commands: [
        {
          name: "hang",
          command: `${nodeBin} -e "setTimeout(() => console.log('never'), 10000)"`,
        },
      ],
    });

    assert.equal(res.isError, false);
    assert.match(res.text, /TIMEOUT/);
  });

  it("finishes within the shared call budget and reports commands that never started", async () => {
    const budgetMs = 2_000;
    const start = Date.now();
    const res = await runChecks(
      {
        concurrency: 1,
        timeoutSec: 5,
        commands: [
          { name: "quick", command: `${nodeBin} -e "setTimeout(() => console.log('ok'), 300)"` },
          { name: "hang", command: `${nodeBin} -e "setTimeout(() => {}, 10000)"` },
          { name: "late", command: `${nodeBin} -e "console.log('late')"` },
        ],
      },
      budgetMs,
    );
    const elapsed = Date.now() - start;

    assert.ok(elapsed < budgetMs + 1_000, `call took ${elapsed}ms`);
    assert.match(res.text, /^Checks: 1\/3 passed, 1 failed, 1 not run \(call time budget of 2s used up/);
    assert.match(res.text, /\[PASS \d+ms\] quick/);
    assert.match(res.text, /## \[TIMEOUT \d+ms\] hang/);
    assert.match(res.text, /## \[NOT RUN\] late/);
  });

  it("supports full output mode and rejects invalid inputs", async () => {
    const full = await runChecks({
      outputMode: "full",
      commands: [`${nodeBin} -e "console.log('alpha\\nbeta\\ngamma')"`],
    });
    assert.equal(full.isError, false);
    assert.match(full.text, /alpha\nbeta\ngamma/);

    const empty = await runChecks({ commands: [] });
    assert.equal(empty.isError, true);

    const badSubCwd = await runChecks({
      commands: [{ name: "badcwd", command: "echo hi", cwd: "/nonexistent-agy-fast-dir-12345" }],
    });
    assert.equal(badSubCwd.isError, true);
    assert.match(badSubCwd.text, /does not exist/);

    // Non-string commands[i].cwd returns a clean validation error; boolean timeoutSec falls back
    const nonStrSubCwd = await runChecks({
      commands: [{ name: "bad-type", command: `${nodeBin} -e "0"`, cwd: 123 as unknown as string }],
    });
    assert.equal(nonStrSubCwd.isError, true);
    assert.match(nonStrSubCwd.text, /commands\[0\]\.cwd must be a string/);

    const boolTimeout = await runChecks({
      timeoutSec: false as unknown as number,
      commands: [{ name: "bool-timeout", command: `${nodeBin} -e "setTimeout(() => console.log('ok'), 1150)"` }],
    });
    assert.equal(boolTimeout.isError, false);
    assert.match(boolTimeout.text, /1\/1 passed/);
  });

  it("captures npm ERR! lines and respects tight maxChars across multiple failures", async () => {
    const npmErrScript = [
      "for (let i = 0; i < 80; i++) console.log('verbose build step number ' + i + ' padding padding');",
      "console.error('npm ERR! code ELIFECYCLE');",
      "console.error('npm ERR! errno 1');",
      "for (let i = 0; i < 40; i++) console.log('trailing line ' + i + ' padding padding');",
      "process.exitCode = 1;",
    ].join(" ");

    const res = await runChecks({
      outputMode: "compact",
      maxChars: 1200,
      commands: [
        { name: "npm-fail-1", command: `${nodeBin} -e "${npmErrScript}"` },
        { name: "npm-fail-2", command: `${nodeBin} -e "console.error('FAIL_TWO_MARKER'); process.exit(1)"` },
      ],
    });
    assert.equal(res.isError, false);
    assert.ok(res.text.length <= 1200, `Exceeded maxChars: ${res.text.length}`);
    assert.match(res.text, /npm ERR! code ELIFECYCLE/);
    assert.match(res.text, /FAIL_TWO_MARKER/);
  });

  it("circuit-breaks corrupted commands (boolean/null) and accepts stringified JSON arrays", async () => {
    const bad = await runChecks({
      commands: [true, null] as unknown as never[],
    });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /nested argument serialization corruption/i);
    assert.match(bad.text, /commands\[0\]: received boolean \(true\)/);
    assert.match(bad.text, /commands\[1\]: received null/);

    const ok = await runChecks({
      commands: JSON.stringify([{ name: "json-ok", command: `${nodeBin} -e "console.log('ok')"` }]) as unknown as never[],
    });
    assert.equal(ok.isError, false);
    assert.match(ok.text, /\[PASS/);
  });

  it("detects PowerShell syntax vs cross-platform commands and formats quoted executables", () => {
    assert.equal(
      needsPowerShellOnWindows('node "$env:USERPROFILE\\.gemini\\dist\\benchmark.mjs" --help'),
      true,
    );
    assert.equal(
      needsPowerShellOnWindows('node "$Env:USERPROFILE\\dist\\benchmark.mjs" --help'),
      true,
    );
    assert.equal(
      needsPowerShellOnWindows("echo $ENV:PATH; echo $LastExitCode"),
      true,
    );
    assert.equal(
      needsPowerShellOnWindows("Get-ChildItem src | Select-Object -First 5"),
      true,
    );
    assert.equal(
      needsPowerShellOnWindows("if (Test-Path dist) { Write-Output $LASTEXITCODE }"),
      true,
    );
    assert.equal(needsPowerShellOnWindows("$x = 1; echo $x"), true);
    assert.equal(needsPowerShellOnWindows("echo $(Get-Date)"), true);
    assert.equal(needsPowerShellOnWindows('@("a", "b") -join ","'), true);

    // Cross-platform CLI tools and quoted patterns must NOT false-positive as PowerShell
    assert.equal(needsPowerShellOnWindows("npm test"), false);
    assert.equal(needsPowerShellOnWindows("npm run test-unit"), false);
    assert.equal(needsPowerShellOnWindows("start-server-and-test dev 3000 test"), false);
    assert.equal(needsPowerShellOnWindows("copy-webpack-plugin --version"), false);
    assert.equal(needsPowerShellOnWindows("wait-on http://localhost:3000 && npm test"), false);
    assert.equal(needsPowerShellOnWindows("start-storybook -p 6006"), false);
    assert.equal(needsPowerShellOnWindows("copy-files src dist"), false);
    assert.equal(needsPowerShellOnWindows("npm run build && test-runner"), false);
    assert.equal(needsPowerShellOnWindows('git log --grep="(set-cookie)"'), false);
    assert.equal(needsPowerShellOnWindows('git log --grep="(Get-Item)"'), false);
    assert.equal(needsPowerShellOnWindows('rg "(get-user|set-user)" src/'), false);
    assert.equal(
      needsPowerShellOnWindows('node -e "console.log(JSON.stringify({ msg: \\"(get-id)\\" }))"'),
      false,
    );
    assert.equal(needsPowerShellOnWindows("echo '$env:PATH'"), false);
    assert.equal(needsPowerShellOnWindows('rg "\\$env:FOO" src/'), false);
    assert.equal(
      needsPowerShellOnWindows('"D:\\Program Files\\nodejs\\node.exe" -e "console.log(1)"'),
      false,
    );
    assert.equal(needsPowerShellOnWindows("echo %USERPROFILE%"), false);
    assert.equal(
      needsPowerShellOnWindows('pwsh -NoProfile -Command "Write-Output ok"'),
      false,
    );

    // Quoted executable invocation vs PowerShell string expressions
    assert.equal(
      formatPowerShellCommand('"$Env:USERPROFILE\\bin\\tool.exe" --version'),
      '& "$Env:USERPROFILE\\bin\\tool.exe" --version',
    );
    assert.equal(
      formatPowerShellCommand("'C:\\Tools\\my`tool.exe' --help"),
      "& 'C:\\Tools\\my`tool.exe' --help",
    );
    assert.equal(formatPowerShellCommand('"hello" | Out-Null'), '"hello" | Out-Null');
    assert.equal(formatPowerShellCommand('"$Env:FOO" -eq "bar"'), '"$Env:FOO" -eq "bar"');
    assert.equal(formatPowerShellCommand('"{0}" -f $Env:USERNAME'), '"{0}" -f $Env:USERNAME');
    assert.equal(formatPowerShellCommand('"$Env:PATH".Split(\';\')'), '"$Env:PATH".Split(\';\')');
    assert.equal(formatPowerShellCommand('"$Env:USERPROFILE"[0]'), '"$Env:USERPROFILE"[0]');
    assert.equal(formatPowerShellCommand('"$Env:FOO" > out.txt'), '"$Env:FOO" > out.txt');
    assert.equal(formatPowerShellCommand('"$Env:FOO" 2> err.txt'), '"$Env:FOO" 2> err.txt');
    assert.equal(formatPowerShellCommand('"$Env:FOO" * 3'), '"$Env:FOO" * 3');
    assert.equal(formatPowerShellCommand('"$Env:A", "$Env:B"'), '"$Env:A", "$Env:B"');
    assert.equal(formatPowerShellCommand("'it''s' + $Env:FOO"), "'it''s' + $Env:FOO");
    assert.equal(formatPowerShellCommand('"a""b" -eq $Env:FOO'), '"a""b" -eq $Env:FOO');
    assert.equal(
      formatPowerShellCommand('node "$env:USERPROFILE\\a.js"'),
      'node "$env:USERPROFILE\\a.js"',
    );
    assert.equal(
      formatPowerShellCommand('"$env:FOO"\nGet-Date'),
      '"$env:FOO"\nGet-Date',
    );
    assert.equal(
      formatPowerShellCommand('"$env:FOO" \nGet-Date'),
      '"$env:FOO" \nGet-Date',
    );
    assert.equal(
      formatPowerShellCommand('"$env:FOO"  \t\r\nGet-Date'),
      '"$env:FOO"  \t\r\nGet-Date',
    );
    assert.equal(needsPowerShellOnWindows('echo "C:\\\\" && Get-ChildItem'), true);
    assert.equal(needsPowerShellOnWindows('echo "foo``" && Get-ChildItem'), true);

    // UTF-8 prefix guards non-console hosts and avoids BOM
    const wrapped = buildPowerShellUtf8Command('Write-Output "ok"');
    assert.match(wrapped, /try \{ \[Console\]::OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\) \} catch \{\}/);
    assert.match(wrapped, /\$OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\)/);
    assert.ok(wrapped.endsWith('Write-Output "ok"'));

    // Single-line commands with leading/trailing newlines stay single-line & do NOT route to PowerShell
    assert.equal(hasEmbeddedNewline("npm run build && npm test\n"), false);
    assert.equal(hasEmbeddedNewline("\r\nset NODE_ENV=test && npm test\r\n"), false);
    assert.equal(hasEmbeddedNewline("cd packages/web\nnpm test"), true);
    assert.equal(needsPowerShellOnWindows("npm run build && npm test\n"), false);
    assert.equal(needsPowerShellOnWindows("set NODE_ENV=test && npm test\r\n"), false);
    assert.equal(needsPowerShellOnWindows("echo %USERPROFILE%\n"), false);
    assert.equal(needsPowerShellOnWindows("npm test 2>nul\n"), false);
    // Non-PowerShell multiline commands stay cmd-routed (not PowerShell) so PS 5.1 `&&`/`set`/`%VAR%` stay intact
    assert.equal(needsPowerShellOnWindows("cd packages/web\nnpm run build && npm test"), false);
    assert.equal(needsPowerShellOnWindows("set FOO=bar\necho %FOO%"), false);
    assert.equal(needsPowerShellOnWindows('node -e "\nconst x = 42;\nconsole.log(`val=${x}`);\n"'), false);
    // Genuine PowerShell multiline scripts still detect PowerShell
    assert.equal(needsPowerShellOnWindows('$x = 1\nWrite-Output $x'), true);

    // formatPowerShellCommand: trailing horizontal spaces before \n must NOT turn string literals into `&` calls
    assert.equal(
      formatPowerShellCommand('"hello"\nWrite-Output "world"'),
      '"hello"\nWrite-Output "world"',
    );
    assert.equal(
      formatPowerShellCommand('"hello" \nWrite-Output "world"'),
      '"hello" \nWrite-Output "world"',
    );
    // Quoted executable on line 1 AND line 2+ both get `& ` prepended
    assert.equal(
      formatPowerShellCommand(
        '"C:\\Program Files\\nodejs\\node.exe" -e "console.log(1)"\n"C:\\Program Files\\nodejs\\node.exe" -e "console.log(2)"',
      ),
      '& "C:\\Program Files\\nodejs\\node.exe" -e "console.log(1)"\n& "C:\\Program Files\\nodejs\\node.exe" -e "console.log(2)"',
    );
    // Multiline UTF-8 prefix separates with \n and wraps fail-fast checks (capturing $? before `if`)
    const mlPs = buildPowerShellUtf8Command('$x = 1\nWrite-Output $x');
    assert.match(mlPs, /\$OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\);\n\$global:LASTEXITCODE = \$null/);
    assert.match(mlPs, /\$__agyOk = \$\?; \$__agyCode = \$LASTEXITCODE; if \(\$__agyCode -and \$__agyCode -ne 0\)/);
    // Quoted cmdlet args (`Set-Location "dir"`) and `-e "..."` MUST get fail-fast checks (not treated as continuations)
    const cmdletWrapped = wrapMultilinePowerShellFailFast(
      'Set-Location "missing"\n& "node.exe" -e "process.exit(3)"\nWrite-Output "after"',
    );
    assert.match(cmdletWrapped, /Set-Location "missing"\n\$__agyOk = \$\?;/);
    assert.match(cmdletWrapped, /& "node\.exe" -e "process\.exit\(3\)"\n\$__agyOk = \$\?;/);
    // Block continuations (`else`, Allman `{`, leading `|`, multiline `=` / `+`) stay intact inside wrapMultilinePowerShellFailFast
    const ifElseWrapped = wrapMultilinePowerShellFailFast('if ($true) {\n  Write-Output "a"\n}\nelse {\n  Write-Output "b"\n}');
    assert.doesNotMatch(ifElseWrapped, /\}\n\$__agyOk = \$\?[\s\S]*\nelse/);

    const allmanIfWrapped = wrapMultilinePowerShellFailFast('if ($true)\n{\n  Write-Output "a"\n}');
    assert.doesNotMatch(allmanIfWrapped, /if \(\$true\)\n\$__agyOk = \$\?/);
    assert.match(allmanIfWrapped, /\}\n\$__agyOk = \$\?;/);

    const allmanTryCatchWrapped = wrapMultilinePowerShellFailFast(
      'try\n{\n  Write-Output "t"\n}\ncatch\n{\n  Write-Output "c"\n}',
    );
    assert.doesNotMatch(allmanTryCatchWrapped, /try\n\$__agyOk = \$\?/);
    assert.doesNotMatch(allmanTryCatchWrapped, /\}\n\$__agyOk = \$\?[\s\S]*\ncatch/);
    assert.doesNotMatch(allmanTryCatchWrapped, /catch\n\$__agyOk = \$\?/);
    assert.match(allmanTryCatchWrapped, /\}\n\$__agyOk = \$\?;[^\n]*$/);

    const mlAssignWrapped = wrapMultilinePowerShellFailFast('$x =\n  "hello"\nWrite-Output $x');
    assert.doesNotMatch(mlAssignWrapped, /\$x =\n\$__agyOk = \$\?/);
    assert.match(mlAssignWrapped, /"hello"\n\$__agyOk = \$\?;/);
    assert.match(mlAssignWrapped, /Write-Output \$x\n\$__agyOk = \$\?;/);

    const mlPlusWrapped = wrapMultilinePowerShellFailFast('$x = "a" +\n  "b"\nWrite-Output $x');
    assert.doesNotMatch(mlPlusWrapped, /\$x = "a" \+\n\$__agyOk = \$\?/);
    assert.match(mlPlusWrapped, /"b"\n\$__agyOk = \$\?;/);

    const leadingPipeWrapped = wrapMultilinePowerShellFailFast(
      "Get-ChildItem\n  | Select-Object -First 1",
    );
    assert.doesNotMatch(leadingPipeWrapped, /Get-ChildItem\n\$__agyOk = \$\?/);
    assert.match(leadingPipeWrapped, /\| Select-Object -First 1\n\$__agyOk = \$\?;/);

    const incrementWrapped = wrapMultilinePowerShellFailFast("$i = 0\n$i++\nWrite-Output $i");
    assert.match(incrementWrapped, /\$i\+\+\n\$__agyOk = \$\?;/);

    // P2-1: Multiline `<# ... #>` block comments containing apostrophes must NOT latch single-quote state
    const blockCommentWrapped = wrapMultilinePowerShellFailFast(
      '<#\ndon\'t break\n#>\nSet-Location "missing"\nWrite-Output "after"',
    );
    assert.doesNotMatch(blockCommentWrapped, /#>\n\$__agyOk = \$\?;/);
    assert.match(blockCommentWrapped, /Set-Location "missing"\n\$__agyOk = \$\?;/);
    assert.match(blockCommentWrapped, /Write-Output "after"\n\$__agyOk = \$\?;/);

    const inlineBlockCommentWrapped = wrapMultilinePowerShellFailFast(
      '<# don\'t #> Set-Location "missing"\nWrite-Output "after"',
    );
    assert.match(inlineBlockCommentWrapped, /<# don't #> Set-Location "missing"\n\$__agyOk = \$\?;/);
    assert.match(inlineBlockCommentWrapped, /Write-Output "after"\n\$__agyOk = \$\?;/);

    const trailingBlockCommentWrapped = wrapMultilinePowerShellFailFast(
      'Set-Location "missing" <#\ndon\'t break\n#>\nWrite-Output "after"',
    );
    assert.match(trailingBlockCommentWrapped, /#>\n\$__agyOk = \$\?;/);
    assert.match(trailingBlockCommentWrapped, /Write-Output "after"\n\$__agyOk = \$\?;/);

    const ifCommentElseWrapped = wrapMultilinePowerShellFailFast(
      'if ($true) {\n  Write-Output "a"\n}\n<#\ndon\'t break\n#>\nelse {\n  Write-Output "b"\n}',
    );
    assert.doesNotMatch(ifCommentElseWrapped, /\}\n\$__agyOk = \$\?[\s\S]*\nelse/);
    assert.doesNotMatch(ifCommentElseWrapped, /#>\n\$__agyOk = \$\?[\s\S]*\nelse/);

    assert.equal(
      formatPowerShellCommand('<#\ndon\'t break\n#>\n"C:\\Program Files\\nodejs\\node.exe" -v'),
      '<#\ndon\'t break\n#>\n& "C:\\Program Files\\nodejs\\node.exe" -v',
    );

    // P1-2: Merging caller PowerShell flags preserves caller flags and appends only missing defaults
    assert.deepEqual(mergeWindowsPowerShellFlags([]), [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
    ]);
    assert.deepEqual(mergeWindowsPowerShellFlags(["-ExecutionPolicy", "Bypass"]), [
      "-ExecutionPolicy",
      "Bypass",
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
    ]);
    assert.deepEqual(mergeWindowsPowerShellFlags(["-nop", "-nol"]), [
      "-nop",
      "-nol",
      "-NonInteractive",
    ]);
    assert.deepEqual(mergeWindowsPowerShellFlags(["-NoProf", "-NoLog", "-NONINTER"]), [
      "-NoProf",
      "-NoLog",
      "-NONINTER",
    ]);
    assert.deepEqual(mergeWindowsPowerShellFlags(["-NoLogo"]), [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
    ]);
    assert.deepEqual(mergeWindowsPowerShellFlags(["-ep", "RemoteSigned", "-NonInteractive"]), [
      "-ep",
      "RemoteSigned",
      "-NonInteractive",
      "-NoLogo",
      "-NoProfile",
    ]);
    for (const noLogoAlias of ["-nol", "-nolo", "-nolog", "-nologo"]) {
      assert.deepEqual(mergeWindowsPowerShellFlags([noLogoAlias]), [
        noLogoAlias,
        "-NoProfile",
        "-NonInteractive",
      ]);
    }
    for (const noProfileAlias of [
      "-nop",
      "-nopr",
      "-nopro",
      "-noprof",
      "-noprofi",
      "-noprofil",
      "-noprofile",
    ]) {
      assert.deepEqual(mergeWindowsPowerShellFlags([noProfileAlias]), [
        noProfileAlias,
        "-NoLogo",
        "-NonInteractive",
      ]);
    }
    for (const nonInteractiveAlias of [
      "-noni",
      "-nonin",
      "-nonint",
      "-noninte",
      "-noninter",
      "-nonintera",
      "-noninterac",
      "-noninteract",
      "-noninteracti",
      "-noninteractiv",
      "-noninteractive",
    ]) {
      assert.deepEqual(mergeWindowsPowerShellFlags([nonInteractiveAlias]), [
        nonInteractiveAlias,
        "-NoLogo",
        "-NoProfile",
      ]);
    }

    // UTF-16LE Base64 -EncodedCommand encoding and single-line vs multiline args
    const psMultiline = '$x = 1\nWrite-Output $x';
    assert.equal(Buffer.from(encodePowerShellCommand(psMultiline), "base64").toString("utf16le"), psMultiline);
    const singleArgs = buildWindowsPowerShellArgs('Write-Output "ok"');
    assert.deepEqual(singleArgs.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
    const epArgs = buildWindowsPowerShellArgs('Write-Output "ok"', ["-ExecutionPolicy", "Bypass"]);
    assert.deepEqual(epArgs.slice(0, 6), [
      "-ExecutionPolicy",
      "Bypass",
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
    ]);
    const multiArgs = buildWindowsPowerShellArgs(psMultiline);
    assert.deepEqual(multiArgs.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    assert.equal(
      Buffer.from(multiArgs[4]!, "base64").toString("utf16le"),
      buildPowerShellUtf8Command(psMultiline),
    );
    const shortFlagMultiArgs = buildWindowsPowerShellArgs(psMultiline, ["-nop", "-nol"]);
    assert.deepEqual(shortFlagMultiArgs.slice(0, 4), [
      "-nop",
      "-nol",
      "-NonInteractive",
      "-EncodedCommand",
    ]);

    // Explicit multiline pwsh/powershell wrapper parsing (including P1-3 backslash parity & doubled-quote unescaping)
    const explicitParsed = parseExplicitMultilinePowerShell(
      'pwsh -NoProfile -Command "Write-Output 1\nWrite-Output 2"',
    );
    assert.deepEqual(explicitParsed, {
      bin: "pwsh",
      flags: ["-NoProfile"],
      script: "Write-Output 1\nWrite-Output 2",
    });
    assert.deepEqual(
      parseExplicitMultilinePowerShell(
        'pwsh -NoProfile -Command "Write-Output \\"C:\\\\\\"\nWrite-Output 2"',
      ),
      {
        bin: "pwsh",
        flags: ["-NoProfile"],
        script: 'Write-Output "C:\\"\nWrite-Output 2',
      },
    );
    assert.deepEqual(
      parseExplicitMultilinePowerShell(
        'pwsh -NoProfile -Command "Write-Output 1\nWrite-Output C:\\\\"',
      ),
      {
        bin: "pwsh",
        flags: ["-NoProfile"],
        script: "Write-Output 1\nWrite-Output C:\\",
      },
    );
    assert.deepEqual(
      parseExplicitMultilinePowerShell(
        'pwsh -NoProfile -Command "Write-Output ""hello""\nWrite-Output 2"',
      ),
      {
        bin: "pwsh",
        flags: ["-NoProfile"],
        script: 'Write-Output "hello"\nWrite-Output 2',
      },
    );
    assert.deepEqual(
      parseExplicitMultilinePowerShell(
        'powershell.exe -NoProfile -Command "Write-Output \\"C:\\\\\\"\nWrite-Output ""hello"""',
      ),
      {
        bin: "powershell.exe",
        flags: ["-NoProfile"],
        script: 'Write-Output "C:\\"\nWrite-Output "hello"',
      },
    );
    assert.deepEqual(
      parseExplicitMultilinePowerShell(
        'pwsh -ExecutionPolicy Bypass -Command "Write-Output 1\nWrite-Output 2"',
      ),
      {
        bin: "pwsh",
        flags: ["-ExecutionPolicy", "Bypass"],
        script: "Write-Output 1\nWrite-Output 2",
      },
    );
    assert.equal(
      parseExplicitMultilinePowerShell('pwsh -Command "Write-Output 1\nWrite-Output 2" | findstr 1'),
      null,
    );
    assert.equal(
      parseExplicitMultilinePowerShell('pwsh -NoProfile -Command "Write-Output 1\nWrite-Output C:\\\\" && echo "ok"'),
      null,
    );
    assert.equal(
      parseExplicitMultilinePowerShell('powershell -NoProfile -Command Get-Date\necho DONE'),
      null,
    );
    assert.equal(
      parseExplicitMultilinePowerShell('powershell -NoProfile\n-Command "Get-Date"'),
      null,
    );

    // P1-1: Multi-command scripts whose first line starts with `pwsh`/`powershell` fall through
    // to fail-fast cmd batch when every line is a complete single-line command
    for (const multiCmd of [
      "pwsh --version\nnode --version",
      "pwsh -File build.ps1\nnpm test",
      'powershell -NoProfile -Command "Get-Date"\necho DONE',
      'powershell -NoProfile -Command "Get-Date"\npowershell -NoProfile -Command "Get-Location"',
      "powershell -NoProfile -Command Get-Date\necho DONE",
    ]) {
      assert.deepEqual(
        planWindowsShellRoute(multiCmd),
        { kind: "cmd-multiline-batch", command: multiCmd },
        `Expected cmd-multiline-batch for: ${multiCmd}`,
      );
    }
    // Unparseable multiline quoted explicit PowerShell still fails fast with an explicit error
    assert.equal(
      planWindowsShellRoute('pwsh -Command "Write-Output 1\nWrite-Output 2" | findstr 1').kind,
      "explicit-ps-multiline-error",
    );
    assert.equal(
      planWindowsShellRoute('pwsh -Command "Write-Output 1\nWrite-Output 2"\necho DONE').kind,
      "explicit-ps-multiline-error",
    );
    assert.equal(
      planWindowsShellRoute("pwsh -Command 'Write-Output ''a''\nWrite-Output 2' | findstr a").kind,
      "explicit-ps-multiline-error",
    );
    assert.equal(hasNewlineInsideQuotes("echo ''\nnpm test"), false);
    // Standalone single-line explicit PowerShell (#81) stays on explicit-ps-single
    assert.equal(
      planWindowsShellRoute('powershell -Command "Get-Date"\n').kind,
      "explicit-ps-single",
    );
    // Valid multiline explicit PowerShell routes to explicit-ps-multiline with normalized requestedBin
    assert.deepEqual(
      planWindowsShellRoute('pwsh -ExecutionPolicy Bypass -Command "Write-Output 1\nWrite-Output 2"'),
      {
        kind: "explicit-ps-multiline",
        requestedBin: "pwsh",
        bin: "pwsh",
        flags: ["-ExecutionPolicy", "Bypass"],
        script: "Write-Output 1\nWrite-Output 2",
      },
    );

    // P1-4: Leading/trailing whitespace is consistently trimmed before `;` chaining analysis
    assert.equal(needsPowerShellOnWindows("  git status; git diff\n"), true);
    assert.equal(needsPowerShellOnWindows("  git status;   \n"), false);

    // Direct multiline quoted argument parsing preserves backticks, `${x}`, and `\"` verbatim
    const directMlCmd = 'node -e "\nconst x = 42;\nconsole.log(`val=${x}`);\n"';
    assert.equal(hasNewlineInsideQuotes(directMlCmd), true);
    assert.equal(hasNewlineInsideQuotes("cd packages/web\nnpm test"), false);
    // Contractions, cmd comments (`rem`/`@rem`/`::`), and unclosed single quotes must NOT false-positive
    assert.equal(hasNewlineInsideQuotes("echo don't fail\nnpm test"), false);
    assert.equal(hasNewlineInsideQuotes("echo don't fail\necho it's ok"), false);
    assert.equal(hasNewlineInsideQuotes("echo can't stop\necho foo'bar"), false);
    assert.equal(hasNewlineInsideQuotes("rem it's fine\nnpm test"), false);
    assert.equal(hasNewlineInsideQuotes("  @REM 'quoted\nnpm test"), false);
    assert.equal(hasNewlineInsideQuotes(":: don't touch\nnpm test"), false);
    assert.equal(hasNewlineInsideQuotes("echo 'unclosed\nnpm test"), false);
    // Genuine multiline single-quoted and double-quoted args still return true
    assert.equal(hasNewlineInsideQuotes("node -e 'console.log(1)\nconsole.log(2)'"), true);
    assert.equal(hasNewlineInsideQuotes("node -e 'a\nb' && echo ok"), true);
    assert.equal(hasNewlineInsideQuotes("foo --msg='a\nb'"), true);
    assert.equal(hasNewlineInsideQuotes('echo "a\nb"\necho c'), true);

    assert.deepEqual(parseDirectMultilineCommand(directMlCmd), {
      bin: "node",
      args: ["-e", "\nconst x = 42;\nconsole.log(`val=${x}`);\n"],
    });
    assert.deepEqual(
      parseDirectMultilineCommand('node -e "console.log(1)\nconsole.log(2)"'),
      {
        bin: "node",
        args: ["-e", "console.log(1)\nconsole.log(2)"],
      },
    );
    assert.deepEqual(
      parseDirectMultilineCommand('"C:\\Program Files\\nodejs\\node.exe" -e "a\nb"'),
      {
        bin: "C:\\Program Files\\nodejs\\node.exe",
        args: ["-e", "a\nb"],
      },
    );
    assert.equal(parseDirectMultilineCommand('node -e "\nconsole.log(1)\n" | findstr 1'), null);
    // Arbitrary .cmd/.bat files must NEVER be spawned with `shell: false` (Node 20.12+/22 EINVAL)
    assert.equal(parseDirectMultilineCommand('mytool.cmd -e "\nhello\n"'), null);
    assert.equal(parseDirectMultilineCommand('"C:\\tools\\mytool.bat" -e "\nhello\n"'), null);
    assert.equal(parseDirectMultilineCommand('MYTOOL.BAT -e "\nhello\n"'), null);
    assert.equal(parseDirectMultilineCommand('npm -e "\nhello\n"'), null);

    // Fail-fast Windows .cmd batch script generation preserves real %ENV%, doubles stray/format %, and prefixes `call` on .cmd/.bat shims
    const batch = buildWindowsCmdBatchScript(
      [
        "cd packages/web",
        "set FOO=bar",
        "echo %FOO% %PATH% %USERPROFILE% %ProgramFiles(x86)% %CommonProgramFiles(x86)% %TEMP% %ERRORLEVEL% %MY_VAR_1%",
        'git log -n 5 --format="%H %s"',
        'git log --format="%h - %s (%an)"',
        'git log --format="%an (%ae)"',
        "git log -n 1 --format=%H",
        "echo %%LITERAL%% %20",
        "npm run build && yarn test",
        '"C:\\Program Files\\nodejs\\npm.cmd" test',
        "echo STEP_2",
        ".\\node_modules\\.bin\\tsc --noEmit",
        '"C:\\tools\\mytool.bat" arg',
        "call npm test",
        'call "C:\\Program Files\\nodejs\\npm.cmd" test',
        "@npm test",
        '@"C:\\Program Files\\nodejs\\npm.cmd" test',
        "@call npm test",
        "node script.js",
        '"C:\\Program Files\\nodejs\\node.exe" script.js',
        "@rem it's a comment",
      ].join("\n"),
    );
    assert.match(batch, /^@echo off\r\n/);
    assert.match(batch, /cd packages\/web\r\nif %ERRORLEVEL% neq 0 exit \/b %ERRORLEVEL%/);
    assert.match(
      batch,
      /echo %FOO% %PATH% %USERPROFILE% %ProgramFiles\(x86\)% %CommonProgramFiles\(x86\)% %TEMP% %ERRORLEVEL% %MY_VAR_1%\r\n/,
    );
    assert.match(batch, /git log -n 5 --format="%%H %%s"\r\n/);
    assert.match(batch, /git log --format="%%h - %%s \(%%an\)"\r\n/);
    assert.match(batch, /git log --format="%%an \(%%ae\)"\r\n/);
    assert.match(batch, /git log -n 1 --format=%%H\r\n/);
    assert.match(batch, /echo %%LITERAL%% %%20\r\n/);
    assert.match(batch, /call npm run build && call yarn test\r\n/);
    assert.match(
      batch,
      /call "C:\\Program Files\\nodejs\\npm\.cmd" test\r\nif %ERRORLEVEL% neq 0 exit \/b %ERRORLEVEL%\r\necho STEP_2\r\n/,
    );
    assert.match(batch, /call \.\\node_modules\\\.bin\\tsc --noEmit\r\n/);
    assert.match(batch, /call "C:\\tools\\mytool\.bat" arg\r\n/);
    assert.match(batch, /\r\ncall npm test\r\n/);
    assert.match(batch, /\r\ncall "C:\\Program Files\\nodejs\\npm\.cmd" test\r\n/);
    assert.doesNotMatch(batch, /call call /i);
    assert.match(batch, /\r\n@call npm test\r\n/);
    assert.match(batch, /\r\n@call "C:\\Program Files\\nodejs\\npm\.cmd" test\r\n/);
    assert.doesNotMatch(batch, /@call call /i);
    assert.match(batch, /\r\nnode script\.js\r\n/);
    assert.match(batch, /\r\n"C:\\Program Files\\nodejs\\node\.exe" script\.js\r\n/);
    assert.match(batch, /\r\n@rem it's a comment\r\n$/);

    // P2-2: Unbalanced literal `(` in arguments (e.g. `echo (hello`) must NOT stick parenDepth
    // and suppress subsequent fail-fast checks, while real multiline `if (...)` / `(...)` blocks stay intact
    const unbalancedParenBatch = buildWindowsCmdBatchScript(
      "echo (hello\nexit /b 1\necho AFTER",
    );
    assert.equal(
      unbalancedParenBatch,
      [
        "@echo off",
        "echo (hello",
        "if %ERRORLEVEL% neq 0 exit /b %ERRORLEVEL%",
        "exit /b 1",
        "if %ERRORLEVEL% neq 0 exit /b %ERRORLEVEL%",
        "echo AFTER",
        "if %ERRORLEVEL% neq 0 exit /b %ERRORLEVEL%",
        "",
      ].join("\r\n"),
    );

    const strayParenPairBatch = buildWindowsCmdBatchScript(
      "echo (hello\necho world)\nexit /b 1\necho AFTER",
    );
    assert.match(
      strayParenPairBatch,
      /exit \/b 1\r\nif %ERRORLEVEL% neq 0 exit \/b %ERRORLEVEL%\r\necho AFTER/,
    );

    const validIfBlockBatch = buildWindowsCmdBatchScript(
      "if exist foo (\n  echo ok\n)\necho AFTER",
    );
    assert.equal(
      validIfBlockBatch,
      [
        "@echo off",
        "if exist foo (",
        "  echo ok",
        ")",
        "if %ERRORLEVEL% neq 0 exit /b %ERRORLEVEL%",
        "echo AFTER",
        "if %ERRORLEVEL% neq 0 exit /b %ERRORLEVEL%",
        "",
      ].join("\r\n"),
    );

    const validIfElseBlockBatch = buildWindowsCmdBatchScript(
      "if exist foo (\n  echo ok\n) else (\n  echo missing\n)\necho AFTER",
    );
    assert.equal(
      validIfElseBlockBatch,
      [
        "@echo off",
        "if exist foo (",
        "  echo ok",
        ") else (",
        "  echo missing",
        ")",
        "if %ERRORLEVEL% neq 0 exit /b %ERRORLEVEL%",
        "echo AFTER",
        "if %ERRORLEVEL% neq 0 exit /b %ERRORLEVEL%",
        "",
      ].join("\r\n"),
    );

    const validGroupedBlockBatch = buildWindowsCmdBatchScript(
      "(\n  echo one\n  echo two\n)\necho AFTER",
    );
    assert.equal(
      validGroupedBlockBatch,
      [
        "@echo off",
        "(",
        "  echo one",
        "  echo two",
        ")",
        "if %ERRORLEVEL% neq 0 exit /b %ERRORLEVEL%",
        "echo AFTER",
        "if %ERRORLEVEL% neq 0 exit /b %ERRORLEVEL%",
        "",
      ].join("\r\n"),
    );

    const unclosedIfBatch = buildWindowsCmdBatchScript(
      "if exist foo (\n  echo oops\nexit /b 1\necho AFTER",
    );
    assert.match(
      unclosedIfBatch,
      /exit \/b 1\r\nif %ERRORLEVEL% neq 0 exit \/b %ERRORLEVEL%\r\necho AFTER/,
    );
  });

  it("resolves pwsh -> powershell.exe -> null fallback chain and caches probe results", async () => {
    try {
      resetWindowsShellCache();
      const probed: string[] = [];
      const first = await resolveWindowsPowerShell(async (bin) => {
        probed.push(bin);
        return bin === "pwsh";
      });
      const cached = await resolveWindowsPowerShell(async (bin) => {
        probed.push(`unexpected-${bin}`);
        return false;
      });
      assert.equal(first, "pwsh");
      assert.equal(cached, "pwsh");
      assert.deepEqual(probed, ["pwsh"]);

      resetWindowsShellCache();
      const fallbackProbed: string[] = [];
      const second = await resolveWindowsPowerShell(async (bin) => {
        fallbackProbed.push(bin);
        return bin === "powershell.exe";
      });
      assert.equal(second, "powershell.exe");
      assert.deepEqual(fallbackProbed, ["pwsh", "powershell.exe"]);

      resetWindowsShellCache();
      const noneProbed: string[] = [];
      const third = await resolveWindowsPowerShell(async (bin) => {
        noneProbed.push(bin);
        return false;
      });
      assert.equal(third, null);
      assert.deepEqual(noneProbed, ["pwsh", "powershell.exe"]);
    } finally {
      resetWindowsShellCache();
    }
  });

  it("routes unquoted Windows ';' chaining to PowerShell while keeping cmd.exe and PS 5.1-incompatible chains intact", () => {
    const mustRouteToPowerShell = [
      "agent-reach --version 2>&1; agent-reach --help 2>&1",
      "git status; git diff --stat",
      "node -v ; npm -v ; python --version",
      'echo "a && b"; echo "c || d"',
      "echo 'a && b'; echo 'c || d'",
      'echo "a; b"; echo "c; d"',
      'echo "C:\\\\"; echo ok',
      "echo a | findstr a; echo b",
      "dir C:\\; dir D:\\",
      '& "C:\\bin\\a.exe" -v; & "C:\\bin\\b.exe" -v',
      'echo a | & "C:\\bin\\b.exe"; echo c',
      'git log -n 5 --format="%h %s"; git status',
      'echo "set FOO=bar"; echo baz',
      'echo "if errorlevel 1"; echo baz',
      'echo "2>nul"; echo baz',
      "npm run build && echo $LASTEXITCODE; echo done",
      "call-api --check; echo done",
      "rem-tool --version; rem-tool --help",
      "goto-def --check; echo done",
    ];
    for (const cmd of mustRouteToPowerShell) {
      assert.equal(
        needsPowerShellOnWindows(cmd),
        true,
        `Expected PowerShell routing for: ${cmd}`,
      );
    }

    const mustStayOnCmd = [
      // Quoted semicolons only
      `node -e "console.log('a; b')"`,
      "echo 'foo; bar'",
      // Compact non-whitespace semicolon parameters
      "java -cp a.jar;b.jar Main",
      'java -cp a.jar;"C:\\Program Files\\b.jar" Main',
      'java -cp "C:\\a.jar";b.jar Main',
      'java -cp "C:\\a.jar";"C:\\b.jar" Main',
      "msbuild /p:Configuration=Release;Platform=x64",
      "cmake -DCMAKE_PREFIX_PATH=C:\\a;C:\\b .",
      "foo --opt=a;b",
      // Explicit cmd.exe env vars and syntax
      "echo %USERPROFILE%; echo done",
      'echo "%USERPROFILE%"; echo done',
      "echo %ProgramFiles(x86)%; echo done",
      "set FOO=bar; echo baz",
      "@set FOO=bar; echo baz",
      'set "FOO=bar"; echo baz',
      '@set "FOO=bar"; echo baz',
      'echo ok; set "FOO=bar"',
      "set /a x=1; echo done",
      "setlocal; echo done",
      "if errorlevel 1 echo fail; echo done",
      "if not exist dist mkdir dist; echo done",
      "if defined NODE_ENV echo ok; echo done",
      'if /i "a"=="A" echo eq; echo done',
      'if "a"=="b" echo eq; echo done',
      'for /f "tokens=1" %i in (a.txt) do echo %i; echo done',
      "cd /d D:\\project; dir",
      "rem note; see docs",
      ":: note; see docs",
      "echo a 2>nul; echo b 2>nul",
      // Mixed unquoted ';' with PowerShell 5.1-incompatible chain operators
      "npm run build && npm test; echo done",
      "npm test || echo fail; echo done",
      "echo a & echo b; echo c",
      '"C:\\bin\\a.exe" & echo b; echo c',
      "echo a&echo b; echo c",
      // Escaped, trailing, or leading semicolons
      "find . -exec echo {} \\; -print",
      "echo foo^; bar",
      "echo foo`; bar",
      "git status;",
      "git status;   ",
      "git status;   \ngit diff",
      "; echo leading",
    ];
    for (const cmd of mustStayOnCmd) {
      assert.equal(
        needsPowerShellOnWindows(cmd),
        false,
        `Expected cmd.exe routing for: ${cmd}`,
      );
    }
  });

  it("decodes UTF-8, truncated UTF-8 tails, and legacy codepage buffers cleanly", () => {
    assert.equal(parseWindowsCodePage("Active code page: 936\r\n"), "gb18030");
    assert.equal(parseWindowsCodePage("Active code page: 866\r\n"), "ibm866");
    assert.equal(parseWindowsCodePage("Active code page: 874\r\n"), "windows-874");
    assert.equal(parseWindowsCodePage("Active code page: 1253\r\n"), "windows-1253");
    assert.equal(parseWindowsCodePage("Active code page: 1255\r\n"), "windows-1255");
    assert.equal(parseWindowsCodePage("Active code page: 1257\r\n"), "windows-1257");
    assert.equal(parseWindowsCodePage("Active code page: 1258\r\n"), "windows-1258");
    assert.equal(parseWindowsCodePage("Active code page: 65001\r\n"), null);
    assert.equal(parseWindowsCodePage("no digits here"), null);

    const utf8 = Buffer.from("中文 UTF-8 输出 OK", "utf8");
    assert.equal(decodeProcessOutput(utf8, false, "gb18030"), "中文 UTF-8 输出 OK");

    // Simulate maxOutputBytes cutting a 3-byte UTF-8 character mid-sequence
    const midCut = Buffer.concat([Buffer.from("中文", "utf8"), Buffer.from([0xe8, 0xbe])]);
    assert.equal(decodeProcessOutput(midCut, true, "gb18030"), "中文");

    // GBK bytes for "'x' 不是"
    const gbk = Buffer.from("27782720b2bbcac7", "hex");
    assert.equal(decodeProcessOutput(gbk, false, "gb18030"), "'x' 不是");

    // Multi-line pure GBK preserves line endings and decodes every line
    const multiGbk = Buffer.from("27782720b2bbcac70d0a27792720b2bbcac7", "hex");
    assert.equal(decodeProcessOutput(multiGbk, false, "gb18030"), "'x' 不是\r\n'y' 不是");

    // Mixed UTF-8 + GBK lines (e.g. chained `python && node` on Windows CP936)
    // must keep valid UTF-8 lines intact instead of turning the whole buffer into mojibake
    const mixed = Buffer.concat([
      Buffer.from("ℹ pass 11\r\n", "utf8"),
      Buffer.from("构建产物校验通过 → 404\n", "utf8"),
      Buffer.from("27782720b2bbcac70d0a", "hex"),
      Buffer.from("尾部 UTF-8 保留", "utf8"),
    ]);
    assert.equal(
      decodeProcessOutput(mixed, false, "gb18030"),
      "ℹ pass 11\r\n构建产物校验通过 → 404\n'x' 不是\r\n尾部 UTF-8 保留",
    );

    // Mixed GBK line followed by a UTF-8 final line truncated mid-character
    const mixedTrunc = Buffer.concat([
      Buffer.from("27782720b2bbcac70a", "hex"),
      Buffer.from("中文", "utf8"),
      Buffer.from([0xe8, 0xbe]),
    ]);
    assert.equal(decodeProcessOutput(mixedTrunc, true, "gb18030"), "'x' 不是\n中文");
  });

  it("folds oversized command output with Head-Tail preservation and UTF-8/surrogate safety", async () => {
    const loneSurrogateRe =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

    // Direct unit checks on Head-Tail helpers (ASCII, CJK, 4-byte emoji)
    const lines = [
      "HEAD_ROOT_CAUSE: TypeError at src/app.ts:12",
      ...Array.from({ length: 80 }, (_, i) => `middle noise line ${i}: ${"x".repeat(40)}`),
      "TAIL_FINAL_SUMMARY: 1 failed, 42 passed (1.2s)",
    ];
    const bigText = lines.join("\n");
    const folded = truncateHeadTailWithNotice(bigText, 420);
    assert.ok(folded.length <= 420, `expected <=420 chars, got ${folded.length}`);
    assert.match(folded, /HEAD_ROOT_CAUSE/);
    assert.match(folded, /\[truncated: folded \d+ middle chars; total \d+ chars\]/);
    assert.match(folded, /TAIL_FINAL_SUMMARY/);

    const emojiText = "头部日志🚀\n" + "中间数据🔥测试".repeat(200) + "\n尾部汇总✅完成";
    const foldedBytes = truncateHeadTailWithByteNotice(emojiText, 260);
    assert.ok(
      Buffer.byteLength(foldedBytes, "utf8") <= 260,
      `expected <=260 UTF-8 bytes, got ${Buffer.byteLength(foldedBytes, "utf8")}`,
    );
    assert.match(foldedBytes, /头部日志/);
    assert.match(foldedBytes, /\[truncated: folded \d+ middle bytes; total \d+ bytes\]/);
    assert.match(foldedBytes, /尾部汇总✅完成/);
    assert.equal(loneSurrogateRe.test(foldedBytes), false);

    // Tail slicers never create lone UTF-16 surrogates
    assert.equal(loneSurrogateRe.test(sliceSafeCharsTail("a" + "🚀".repeat(20), 5)), false);
    assert.equal(loneSurrogateRe.test(sliceUtf8BytesTail("a" + "🚀".repeat(20), 6)), false);
    assert.ok(Buffer.byteLength(sliceUtf8BytesTail("中文🚀测试", 7), "utf8") <= 7);

    // fitSectionsToByteBudget in head-tail mode preserves head + tail under tight byte cap
    const fitted = fitSectionsToByteBudget([emojiText], 500, 260, "\n\n", "head-tail");
    assert.ok(Buffer.byteLength(fitted, "utf8") <= 260);
    assert.match(fitted, /头部日志/);
    assert.match(fitted, /尾部汇总✅完成/);

    // Multi-section fitSectionsToByteBudget where BOTH maxChars and maxBytes bind must preserve all section headers
    const multiMixed = fitSectionsToByteBudget(
      [
        "## [FAIL] check-1\n" + "a".repeat(4500),
        "## [FAIL] check-2\n" + "b".repeat(4500),
        "## [FAIL] check-3\n" + "中".repeat(450) + "c".repeat(6000),
      ],
      8000,
      8800,
      "\n\n",
      "head-tail",
    );
    assert.ok(multiMixed.length <= 8000);
    assert.ok(Buffer.byteLength(multiMixed, "utf8") <= 8800);
    assert.match(multiMixed, /## \[FAIL\] check-1/);
    assert.match(multiMixed, /## \[FAIL\] check-2/);
    assert.match(multiMixed, /## \[FAIL\] check-3/);

    // Tight budgets on huge inputs never produce 0-content notices
    const tinyCharTrunc = truncateWithNotice("a".repeat(1_000_000), 49);
    assert.ok(tinyCharTrunc.length <= 49);
    assert.ok(!tinyCharTrunc.startsWith("\n... [truncated: showed 0"));
    const tinyByteTrunc = truncateWithByteNotice("a".repeat(1_000_000), 56);
    assert.ok(Buffer.byteLength(tinyByteTrunc, "utf8") <= 56);
    assert.ok(!tinyByteTrunc.startsWith("\n... [truncated: showed 0"));

    // End-to-end run_checks compact + full modes preserve actual stdout/stderr head AND tail
    // (dynamic token construction ensures tokens never appear in the echoed `$ node -e ...` line)
    const script = [
      "const h = String.fromCharCode(70,73,82,83,84) + '_OUT_HEAD';",
      "const t = String.fromCharCode(84,65,73,76) + '_OUT_END';",
      "console.error(h + ': Error in module A');",
      "for (let i = 0; i < 60; i++) console.error('Error: duplicate noisy failure line ' + i + ' ' + 'z'.repeat(60));",
      "console.error(t + ': 61 errors found in suite');",
      "process.exitCode = 1;",
    ].join(" ");
    const compactRes = await runChecks({
      outputMode: "compact",
      maxChars: 900,
      commands: [{ name: "head-tail-compact", command: `${nodeBin} -e ${JSON.stringify(script)}` }],
    });
    assert.equal(compactRes.isError, false);
    assert.ok(compactRes.text.length <= 900);
    assert.match(compactRes.text, /FIRST_OUT_HEAD: Error in module A/);
    assert.match(compactRes.text, /\[truncated: \d+ lines omitted\]/);
    assert.match(compactRes.text, /TAIL_OUT_END: 61 errors found in suite/);

    const fullRes = await runChecks({
      outputMode: "full",
      maxChars: 900,
      commands: [{ name: "head-tail-full", command: `${nodeBin} -e ${JSON.stringify(script)}` }],
    });
    assert.equal(fullRes.isError, false);
    assert.ok(fullRes.text.length <= 900);
    assert.match(fullRes.text, /FIRST_OUT_HEAD: Error in module A/);
    assert.match(fullRes.text, /\[truncated: folded \d+ middle chars; total [3-9]\d{3,} chars\]/);
    assert.match(fullRes.text, /TAIL_OUT_END: 61 errors found in suite/);
  });

  it("water-fills unused budget in full mode (with head-tail) and uses 2-pass tiered PASS+FAIL pooling in compact mode", async () => {
    const richCmd = (tag: string) =>
      `${nodeBin} -e "for (let i = 0; i < 60; i++) console.log('${tag}_LINE_' + String(i).padStart(2, '0') + '_' + 'x'.repeat(30)); console.log('${tag}' + '_END_TAIL');"`;

    const fullWf = await runChecks({
      outputMode: "full",
      maxChars: 8000,
      concurrency: 4,
      commands: [
        { name: "empty-1", command: `${nodeBin} -e "console.log('[]')"` },
        { name: "empty-2", command: `${nodeBin} -e "console.log('[]')"` },
        { name: "empty-3", command: `${nodeBin} -e "console.log('[]')"` },
        { name: "empty-4", command: `${nodeBin} -e "console.log('[]')"` },
        { name: "rich-1", command: richCmd("RICH1") },
        { name: "rich-2", command: richCmd("RICH2") },
        { name: "rich-3", command: richCmd("RICH3") },
        { name: "rich-4", command: richCmd("RICH4") },
      ],
    });
    assert.equal(fullWf.isError, false);
    assert.ok(fullWf.text.length <= 8000);
    assert.ok(Buffer.byteLength(fullWf.text, "utf8") <= 8_800);
    for (const tag of ["RICH1", "RICH2", "RICH3", "RICH4"]) {
      const matches = fullWf.text.match(new RegExp(`${tag}_LINE_\\d{2}_`, "g")) ?? [];
      assert.ok(matches.length >= 30, `Expected >=30 lines for ${tag}, got ${matches.length}`);
      assert.match(fullWf.text, new RegExp(`${tag}_END_TAIL`));
    }

    // Compact mode: PASS + short FAIL donate unused space to long FAIL; dynamic tokens avoid command-echo false positives
    const longFailScript = [
      "console.log('> @app/web@1.0.0 build');",
      "console.log('> vite build');",
      "console.log('vite v5.4.0 building for production...');",
      "console.log('transforming...');",
      "console.log('✓ 40 modules transformed.');",
      "console.log('rendering chunks...');",
      "console.log('computing gzip size...');",
      "for (let i = 0; i < 15; i++) console.log('dist/assets/chunk-' + i + '.js   12.34 kB │ gzip: 4.12 kB');",
      "console.log('✓ built in 1.10s');",
      "console.error('src/root.ts(1,1): error TS2304: FIRST_' + 'LONG_FAIL_ROOT');",
      "for (let i = 0; i < 45; i++) console.error('src/mid-' + i + '.ts(10,2): error TS2322: cascade line ' + i + ' ' + 'a'.repeat(30));",
      "console.error('src/end.ts(99,5): error TS2345: FINAL_' + 'LONG_FAIL_TAIL');",
      "process.exitCode = 1;",
    ].join(" ");

    const compactWf = await runChecks({
      outputMode: "compact",
      maxChars: 2400,
      commands: [
        { name: "pass-verbose", command: `${nodeBin} -e "console.log('PASS_SUMMARY: ' + 'p'.repeat(420) + ' passed')"` },
        { name: "fail-short", command: `${nodeBin} -e "console.error('Error: SHORT_' + 'FAIL_ONLY'); process.exit(1)"` },
        { name: "fail-long", command: `${nodeBin} -e ${JSON.stringify(longFailScript)}` },
      ],
    });
    assert.equal(compactWf.isError, false);
    assert.ok(compactWf.text.length <= 2400);
    assert.match(compactWf.text, /Error: SHORT_FAIL_ONLY/);
    assert.match(compactWf.text, /FIRST_LONG_FAIL_ROOT/);
    assert.match(compactWf.text, /FINAL_LONG_FAIL_TAIL/);
    const longFailSection = compactWf.text.split("## [FAIL")[2] ?? "";
    assert.ok(longFailSection.length > 1400, `Expected water-filled fail-long > 1400 chars, got ${longFailSection.length}`);

    // Mixed ASCII neutral lines + dense CJK failure lines must converge and preserve CJK tail <= 8800 UTF-8 bytes
    const mixedCjkScript = [
      "for (let i = 0; i < 400; i++) console.log('ascii neutral build log ' + i + ' ' + 'a'.repeat(30));",
      "console.error('Error: 首个中文根因_' + 'CJK_ROOT');",
      "for (let i = 0; i < 120; i++) console.error('Error: 中文编译报错详情行_' + i + '_类型不匹配需要检查字段定义和接口约束');",
      "console.error('Error: 最终中文尾部_' + 'CJK_TAIL_FINAL');",
      "process.exitCode = 1;",
    ].join(" ");
    const cjkRes = await runChecks({
      outputMode: "compact",
      maxChars: 8000,
      commands: [{ name: "cjk-mixed", command: `${nodeBin} -e ${JSON.stringify(mixedCjkScript)}` }],
    });
    assert.equal(cjkRes.isError, false);
    assert.ok(Buffer.byteLength(cjkRes.text, "utf8") <= 8_800);
    assert.match(cjkRes.text, /首个中文根因_CJK_ROOT/);
    assert.match(cjkRes.text, /最终中文尾部_CJK_TAIL_FINAL/);
    assert.doesNotMatch(cjkRes.text, /\uFFFD/);

    // Long-named PASS-heavy batch at tight maxChars: 550 must NEVER starve the sole FAIL command
    const longNamePasses = Array.from({ length: 10 }, (_, i) => ({
      name: `very-long-workspace-package-check-name-${String(i).padStart(2, "0")}`,
      command: `${nodeBin} -e "console.log('ok')"`,
    }));
    const starveRes = await runChecks({
      outputMode: "compact",
      maxChars: 550,
      concurrency: 4,
      commands: [
        ...longNamePasses,
        {
          name: "sole-fail",
          command: `${nodeBin} -e "console.error('Error: MUST_SEE_' + 'FAIL_CAUSE'); process.exit(1)"`,
        },
      ],
    });
    assert.equal(starveRes.isError, false);
    assert.ok(starveRes.text.length <= 550);
    assert.match(starveRes.text, /MUST_SEE_FAIL_CAUSE/);

    // Multiple long [NOT RUN] commands must share capped budget so timed-out command still keeps its output
    const notRunStarve = await runChecks({
      outputMode: "compact",
      concurrency: 1,
      maxChars: 800,
      commands: [
        {
          name: "timeout-cmd",
          timeoutSec: 1,
          command: `${nodeBin} -e "console.error('HANG_' + 'ROOT_CAUSE'); setTimeout(() => {}, 5000)"`,
        },
        ...Array.from({ length: 5 }, (_, i) => ({
          name: `not-run-${i}`,
          command: `${nodeBin} -e "const huge = '${"x".repeat(300)}'; console.log(huge)"`,
        })),
      ],
    }, 1050);
    assert.equal(notRunStarve.isError, false);
    assert.ok(notRunStarve.text.length <= 800);
    assert.match(notRunStarve.text, /TIMED OUT/);
    assert.match(notRunStarve.text, /HANG_ROOT_CAUSE/);
    assert.match(notRunStarve.text, /\[NOT RUN\] not-run-0/);
  });

  it("transparently unwraps only safe Windows powershell -Command wrappers around allowlisted CLI binaries", () => {
    // Safe allowlisted single-command wrappers -> unwrapped
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('powershell -Command "git status --short"'),
      "git status --short",
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('powershell.exe -NoProfile -NonInteractive -NoLogo -c "npm test"'),
      "npm test",
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand("pwsh -NoP -Command 'rg \"foo bar\" src'"),
      'rg "foo bar" src',
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand("powershell -NoProfile -Command git log -n 5 --oneline"),
      "git log -n 5 --oneline",
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('pwsh.exe -c "pytest -q tests/test_auth.py"'),
      "pytest -q tests/test_auth.py",
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('powershell -Command "go test ./..."'),
      "go test ./...",
    );

    // Unsafe aliases, cmdlets, pipes, env vars, quoting edge cases, or extra flags -> NEVER unwrapped
    const mustKeepOriginal = [
      'powershell -Command "del temp.txt"',
      'powershell -Command "rm -Recurse -Force build"',
      'powershell -Command "ls -la"',
      'powershell -Command "dir"',
      'powershell -Command "echo hello"',
      'powershell -Command "curl https://example.com"',
      'powershell -Command "Get-ChildItem | Select-Object -First 5"',
      'powershell -Command "git status | findstr M"',
      'powershell -Command "git status && npm test"',
      'powershell -Command "git status; npm test"',
      'powershell -Command "git status > out.txt"',
      'powershell -Command "git log -n 5 --format=%H"',
      `powershell -Command "git log -n 5 --format='%h %s'"`,
      'powershell -Command "node -e $env:FOO"',
      'powershell -Command "git status" && echo done',
      'powershell -ExecutionPolicy Bypass -Command "git status"',
      'powershell -File build.ps1',
      'powershell -EncodedCommand Z2l0IHN0YXR1cw==',
      'powershell -WorkingDirectory C:\\repo -Command "git status"',
      'powershell -Command "git.ps1 status"',
      'powershell -Command "./git status"',
      'powershell -Command "node -e \\"console.log(1)\\""',
      "powershell -Command 'rg \"foo\\\\\" src'",
      'powershell -Command "rg foo\\\\"',
      'powershell -Command "rg foo\\\\\\\\"',
      'powershell -Command "rg \u2018foo bar\u2019 src"',
      'powershell -Command "git log \u2013oneline"',
      'powershell -Command "git\u00a0status"',
      "git status --short",
    ];
    for (const cmd of mustKeepOriginal) {
      assert.equal(
        unwrapTrivialWindowsPowerShellCommand(cmd),
        cmd,
        `Must NOT unwrap: ${cmd}`,
      );
    }
  });

  if (process.platform === "win32") {
    it("executes PowerShell $env: variables, UTF-8 Unicode output, and cmdlets cleanly on Windows", async () => {
      const prev = process.env.AGY_FAST_PWSH_TEST;
      process.env.AGY_FAST_PWSH_TEST = "pwsh_env_expanded_ok";
      try {
        const res = await runChecks({
          outputMode: "full",
          commands: [
            {
              name: "win-ps-env",
              command: `${nodeBin} -e "console.log(process.argv[1])" "$Env:AGY_FAST_PWSH_TEST"`,
            },
            {
              name: "win-ps-unicode",
              command: 'Write-Output "✔ 🚀 $Env:AGY_FAST_PWSH_TEST"',
            },
            {
              name: "win-missing-cmd-encoding",
              command: "agy_fast_nonexistent_cmd_xyz --version",
            },
          ],
        });
        assert.equal(res.isError, false);
        assert.match(res.text, /Checks: 2\/3 passed, 1 failed/);
        assert.match(res.text, /✔ 🚀 pwsh_env_expanded_ok/);
        assert.doesNotMatch(res.text, /\uFFFD/);
      } finally {
        if (prev === undefined) {
          delete process.env.AGY_FAST_PWSH_TEST;
        } else {
          process.env.AGY_FAST_PWSH_TEST = prev;
        }
      }
    });

    it("executes unquoted ';'-chained commands end-to-end on Windows without cmd.exe swallowing trailing commands", async () => {
      const res = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "win-semicolon-chain",
            command: `node -e "console.log('SEMI_' + 'FIRST')" 2>&1; node -e "console.log('SEMI_' + 'SECOND')" 2>&1`,
          },
          {
            name: "win-semicolon-call-op",
            command: `& ${nodeBin} -e "console.log('CALL_' + 'ONE')" 2>&1; & ${nodeBin} -e "console.log('CALL_' + 'TWO')" 2>&1`,
          },
        ],
      });
      assert.equal(res.isError, false);
      assert.match(res.text, /Checks: 2\/2 passed/);
      assert.match(res.text, /SEMI_FIRST[\r\n]+SEMI_SECOND/);
      assert.match(res.text, /CALL_ONE[\r\n]+CALL_TWO/);
    });

    it("executes explicit powershell -Command scripts directly with -NoProfile and UTF-8 OutputEncoding on Windows", async () => {
      const res = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "explicit-ps-double-quoted",
            command:
              'powershell -Command "Write-Output \'✔ 🚀 中文\'; Get-Item package.json | Select-Object -ExpandProperty Name"',
          },
          {
            name: "explicit-ps-single-quoted-pipe",
            command:
              "powershell -Command 'Write-Output \"single-pipe-ok\" | ForEach-Object { $_ }'",
          },
        ],
      });
      assert.equal(res.isError, false);
      assert.match(res.text, /Checks: 2\/2 passed/);
      assert.match(res.text, /✔ 🚀 中文/);
      assert.match(res.text, /package\.json/);
      assert.match(res.text, /single-pipe-ok/);
      assert.doesNotMatch(res.text, /\uFFFD/);
      assert.doesNotMatch(res.text, /Set-PSReadLineOption/);
    });

    it("falls back cleanly without crashing when taskkill is unavailable on command timeout", async () => {
      const savedEnv = { ...process.env };
      const savedPath = process.env.PATH;
      const savedSystemRoot = process.env.SystemRoot;
      const savedWindir = process.env.WINDIR;
      try {
        // 1. Empty PATH with intact SystemRoot resolves System32\taskkill.exe directly
        process.env.PATH = "";
        const resWithSysRoot = await execBinaryAsync(
          process.execPath,
          ["-e", "setTimeout(() => {}, 10000)"],
          { cwd: process.cwd(), timeoutMs: 250, env: savedEnv },
        );
        assert.equal(resWithSysRoot.timedOut, true);
        assert.notEqual(resWithSysRoot.signal, "SIGKILL");
        assert.ok(resWithSysRoot.durationMs < 1400, `expected prompt termination, got ${resWithSysRoot.durationMs}ms`);

        // 2. Empty PATH + missing SystemRoot/WINDIR emits async spawn ENOENT, handled by error listener + fallbackKill
        delete process.env.SystemRoot;
        delete process.env.WINDIR;
        const resNoTaskkill = await execBinaryAsync(
          process.execPath,
          ["-e", "setTimeout(() => {}, 10000)"],
          { cwd: process.cwd(), timeoutMs: 250, env: savedEnv },
        );
        assert.equal(resNoTaskkill.timedOut, true);
        assert.notEqual(resNoTaskkill.signal, "SIGKILL");
        assert.ok(resNoTaskkill.durationMs < 1400, `expected fallbackKill before settle timer, got ${resNoTaskkill.durationMs}ms`);

        // 3. Invalid SystemRoot (nonexistent bin + invalid cwd) also emits async ENOENT handled by fallbackKill
        process.env.SystemRoot = path.join(os.tmpdir(), "agy-fast-nonexistent-sysroot");
        const resBadSysRoot = await execBinaryAsync(
          process.execPath,
          ["-e", "setTimeout(() => {}, 10000)"],
          { cwd: process.cwd(), timeoutMs: 250, env: savedEnv },
        );
        assert.equal(resBadSysRoot.timedOut, true);
        assert.notEqual(resBadSysRoot.signal, "SIGKILL");
        assert.ok(resBadSysRoot.durationMs < 1400, `expected fallbackKill before settle timer, got ${resBadSysRoot.durationMs}ms`);
      } finally {
        if (savedPath === undefined) delete process.env.PATH;
        else process.env.PATH = savedPath;
        if (savedSystemRoot === undefined) delete process.env.SystemRoot;
        else process.env.SystemRoot = savedSystemRoot;
        if (savedWindir === undefined) delete process.env.WINDIR;
        else process.env.WINDIR = savedWindir;
      }
    });

    it("executes trailing-newline single-line cmd, fail-fast multiline cmd/PS, direct multiline node -e, and explicit pwsh across pwsh 7 AND Windows PowerShell 5.1", async () => {
      // 1. Single-line cmd idioms with trailing \n stay in cmd.exe (works even on PS 5.1-only hosts)
      const trailingSingle = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "win-trailing-nl-cmd",
            command: `set AGY_TR_TEST=ok_val && ${nodeBin} -e "console.log(process.env.AGY_TR_TEST)" 2>nul\n`,
          },
        ],
      });
      assert.equal(trailingSingle.isError, false);
      assert.match(trailingSingle.text, /Checks: 1\/1 passed/);
      assert.match(trailingSingle.text, /ok_val/);

      // 2. Non-PowerShell multiline commands: native cmd batch fail-fast + direct multiline node -e with backticks/${x}
      const cmdMultiline = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "win-cmd-ml-ok",
            command: "set AGY_ML=batch_ok\necho STEP_1_%AGY_ML%\necho STEP_2_OK",
          },
          {
            name: "win-cmd-ml-fail-line1",
            command: `${nodeBin} -e "process.exitCode = 2"\n${nodeBin} -e "console.log('MASK_' + 'FAIL')"`,
          },
          {
            name: "win-cmd-ml-cd-missing",
            command: `cd agy_nonexistent_dir_xyz_999\n${nodeBin} -e "console.log('BAD_' + 'CD_RAN')"`,
          },
          {
            name: "win-cmd-ml-percents-and-apostrophe",
            command: [
              "rem it's fine",
              ":: don't touch",
              "echo don't fail",
              `${nodeBin} -e "console.log('FMT:' + process.argv[1] + '|' + process.argv[2])" "%H %s" "%h - %s (%an)"`,
            ].join("\n"),
          },
          {
            name: "win-direct-node-backticks",
            command: `${nodeBin} -e "\nconst x = 42;\nconsole.log(\`val=\${x}\`);\n"`,
          },
          {
            name: "win-explicit-ps-ml",
            command: 'powershell.exe -NoProfile -Command "Write-Output EXP_PS_1\nWrite-Output EXP_PS_2"',
          },
          {
            name: "win-explicit-ps-ml-backslash-and-quotes",
            command: 'powershell.exe -NoProfile -Command "Write-Output \\"C:\\\\\\"\nWrite-Output ""hello"""',
          },
          {
            name: "win-multi-cmd-ps-then-echo",
            command: 'powershell.exe -NoProfile -Command "Get-Date"\necho P1_1_ECHO_DONE',
          },
          {
            name: "win-multi-cmd-two-ps-lines",
            command:
              'powershell.exe -NoProfile -Command "Write-Output P1_1_PS_ONE"\npowershell.exe -NoProfile -Command "Write-Output P1_1_PS_TWO"',
          },
          {
            name: "win-cmd-unbalanced-paren-failfast",
            command: `echo (hello\n${nodeBin} -e "process.exitCode = 4"\n${nodeBin} -e "console.log('NO_RUN_' + 'PAREN_FAIL')"`,
          },
          {
            name: "win-cmd-valid-if-block",
            command: "if exist package.json (\n  echo IF_BLOCK_OK\n)\necho IF_AFTER_OK",
          },
        ],
      });
      assert.equal(cmdMultiline.isError, false);
      assert.match(cmdMultiline.text, /Checks: 8\/11 passed, 3 failed/);
      assert.match(cmdMultiline.text, /STEP_1_batch_ok/);
      assert.match(cmdMultiline.text, /STEP_2_OK/);
      assert.match(cmdMultiline.text, /FAIL \(exit 2\)\].*win-cmd-ml-fail-line1/);
      assert.doesNotMatch(cmdMultiline.text, /MASK_FAIL/);
      assert.doesNotMatch(cmdMultiline.text, /BAD_CD_RAN/);
      assert.match(cmdMultiline.text, /don't fail/);
      assert.match(cmdMultiline.text, /FMT:%H %s\|%h - %s \(%an\)/);
      assert.match(cmdMultiline.text, /val=42/);
      assert.match(cmdMultiline.text, /EXP_PS_1/);
      assert.match(cmdMultiline.text, /EXP_PS_2/);
      assert.match(cmdMultiline.text, /C:\\[\r\n]+hello/);
      assert.match(cmdMultiline.text, /P1_1_ECHO_DONE/);
      assert.match(cmdMultiline.text, /P1_1_PS_ONE/);
      assert.match(cmdMultiline.text, /P1_1_PS_TWO/);
      assert.match(cmdMultiline.text, /FAIL \(exit 4\)\].*win-cmd-unbalanced-paren-failfast/);
      assert.doesNotMatch(cmdMultiline.text, /NO_RUN_PAREN_FAIL/);
      assert.match(cmdMultiline.text, /IF_BLOCK_OK/);
      assert.match(cmdMultiline.text, /IF_AFTER_OK/);

      // 2b. Quoted .bat shim AND multi-command `pwsh`/`powershell -File` scripts must run all lines
      const tmpBatDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-bat test-"));
      try {
        const batPath = path.join(tmpBatDir, "helper.bat");
        const ps1Path = path.join(tmpBatDir, "helper.ps1");
        await fs.writeFile(batPath, "@echo off\r\necho BAT_STEP_1_OK\r\n", "utf8");
        await fs.writeFile(ps1Path, 'Write-Output "PS1_FILE_STEP_1_OK"\r\n', "utf8");
        resetWindowsShellCache();
        const hasPwsh = (await resolveWindowsPowerShell()) === "pwsh";
        const fileCommands = [
          {
            name: "win-quoted-bat-shim",
            command: `"${batPath}"\necho BAT_STEP_2_OK`,
          },
          {
            name: "win-ps-file-then-node",
            command: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${ps1Path}"\n${nodeBin} -e "console.log('PS_FILE_NEXT_OK')"`,
          },
        ];
        if (hasPwsh) {
          fileCommands.push(
            {
              name: "win-pwsh-version-then-node",
              command: `pwsh --version\n${nodeBin} --version`,
            },
            {
              name: "win-pwsh-file-then-node",
              command: `pwsh -NoProfile -File "${ps1Path}"\n${nodeBin} -e "console.log('PWSH_FILE_NEXT_OK')"`,
            },
          );
        }
        const batRes = await runChecks({
          outputMode: "full",
          commands: fileCommands,
        });
        assert.equal(batRes.isError, false);
        assert.match(
          batRes.text,
          new RegExp(`Checks: ${fileCommands.length}/${fileCommands.length} passed`),
          batRes.text,
        );
        assert.match(batRes.text, /BAT_STEP_1_OK/, batRes.text);
        assert.match(batRes.text, /BAT_STEP_2_OK/, batRes.text);
        assert.match(batRes.text, /PS1_FILE_STEP_1_OK/, batRes.text);
        assert.match(batRes.text, /PS_FILE_NEXT_OK/, batRes.text);
        if (hasPwsh) {
          assert.match(batRes.text, /PowerShell/i, batRes.text);
          assert.match(batRes.text, /PWSH_FILE_NEXT_OK/, batRes.text);
        }
      } finally {
        await fs.rm(tmpBatDir, { recursive: true, force: true });
      }

      // 3. Multiline PowerShell scripts tested explicitly under BOTH default (pwsh 7) AND Windows PowerShell 5.1 (powershell.exe)
      const runPsSuite = async (label: string, supportsLeadingPipe: boolean) => {
        const commands = [
          {
            name: `${label}-ok-with-stderr-warn`,
            command: `$v = "ps_ok"\n${nodeBin} -e "console.error('harmless stderr warn'); process.exitCode = 0"\nWrite-Output "DONE_$v"`,
          },
          {
            name: `${label}-fail-line1-native`,
            command: `$v = "x"\n${nodeBin} -e "process.exitCode = 3"\nWrite-Output ("NO_RUN_" + "NATIVE")`,
          },
          {
            name: `${label}-fail-line1-cmdlet`,
            command: `Set-Location "agy_nonexistent_ps_dir_999"\nWrite-Output ("NO_RUN_" + "CMDLET")`,
          },
          {
            name: `${label}-fail-after-block-comment-apostrophe`,
            command: `<#\ndon't break\n#>\nSet-Location "agy_nonexistent_ps_dir_999"\nWrite-Output ("NO_RUN_" + "BLOCK_COMMENT")`,
          },
          {
            name: `${label}-allman-and-continuations`,
            command: [
              "if ($true)",
              "{",
              '  Write-Output "ALLMAN_IF_OK"',
              "}",
              "try",
              "{",
              '  Write-Output "ALLMAN_TRY_OK"',
              "}",
              "catch",
              "{",
              '  Write-Output "ALLMAN_CATCH"',
              "}",
              "$a =",
              '  "ML_ASSIGN_OK"',
              "Write-Output $a",
              '$b = "ML_" +',
              '  "PLUS_OK"',
              "Write-Output $b",
            ].join("\n"),
          },
        ];
        if (supportsLeadingPipe) {
          commands.push({
            name: `${label}-leading-pipe`,
            command: "Get-ChildItem\n  | Select-Object -First 1",
          });
        }
        const expectedPass = supportsLeadingPipe ? 3 : 2;
        const psRes = await runChecks({
          outputMode: "full",
          commands,
        });
        assert.equal(psRes.isError, false);
        assert.match(
          psRes.text,
          new RegExp(`Checks: ${expectedPass}/${commands.length} passed, 3 failed`),
          `${label}:\n${psRes.text}`,
        );
        assert.match(psRes.text, /DONE_ps_ok/, `${label}:\n${psRes.text}`);
        assert.match(psRes.text, /ALLMAN_IF_OK/, `${label}:\n${psRes.text}`);
        assert.match(psRes.text, /ALLMAN_TRY_OK/, `${label}:\n${psRes.text}`);
        assert.match(psRes.text, /ML_ASSIGN_OK/, `${label}:\n${psRes.text}`);
        assert.match(psRes.text, /ML_PLUS_OK/, `${label}:\n${psRes.text}`);
        assert.match(psRes.text, /FAIL \(exit 3\)\]/, `${label}:\n${psRes.text}`);
        assert.doesNotMatch(psRes.text, /NO_RUN_NATIVE/, `${label}:\n${psRes.text}`);
        assert.doesNotMatch(psRes.text, /NO_RUN_CMDLET/, `${label}:\n${psRes.text}`);
        assert.doesNotMatch(psRes.text, /NO_RUN_BLOCK_COMMENT/, `${label}:\n${psRes.text}`);
      };

      try {
        // Default probe (pwsh 7 on windows-latest)
        resetWindowsShellCache();
        const defaultPs = await resolveWindowsPowerShell();
        await runPsSuite("pwsh7", defaultPs === "pwsh");

        // Force Windows PowerShell 5.1 (powershell.exe) explicitly
        resetWindowsShellCache();
        const ps51 = await resolveWindowsPowerShell(async (bin) => bin === "powershell.exe");
        assert.equal(ps51, "powershell.exe");
        await runPsSuite("ps51", false);

        // Oversized (>28 KB UTF-16LE base64) multiline PowerShell script falls back cleanly to temp UTF-8-BOM .ps1
        const hugeComment = `# ${"x".repeat(12_000)}`;
        const bigPsRes = await runChecks({
          outputMode: "full",
          commands: [
            {
              name: "ps51-oversized-file-fallback",
              command: `${hugeComment}\n$tag = "BIG_PS1_OK"\nWrite-Output $tag`,
            },
          ],
        });
        assert.equal(bigPsRes.isError, false);
        assert.match(bigPsRes.text, /Checks: 1\/1 passed/, bigPsRes.text);
        assert.match(bigPsRes.text, /BIG_PS1_OK/, bigPsRes.text);

        // Unavailable PowerShell on multiline PS script returns explicit error instead of truncating in cmd.exe
        resetWindowsShellCache();
        assert.equal(await resolveWindowsPowerShell(async () => false), null);
        const noPsRes = await runChecks({
          outputMode: "full",
          commands: [{ name: "no-ps-ml", command: '$a = 1\nWrite-Output $a' }],
        });
        assert.match(noPsRes.text, /ERROR/);
        assert.match(noPsRes.text, /requires pwsh or powershell\.exe/i);
      } finally {
        resetWindowsShellCache();
      }
    });
  }

  it("injects non-interactive git env defaults without overriding caller values", async () => {
    const base: NodeJS.ProcessEnv = { CUSTOM_VAR: "keep" };
    const defaulted = withNonInteractiveGitEnv(base);
    assert.equal(defaulted.CUSTOM_VAR, "keep");
    assert.equal(defaulted.GIT_TERMINAL_PROMPT, "0");
    assert.equal(defaulted.GCM_INTERACTIVE, "never");
    assert.equal(base.GIT_TERMINAL_PROMPT, undefined);
    assert.equal(base.GCM_INTERACTIVE, undefined);

    const overridden = withNonInteractiveGitEnv({
      GIT_TERMINAL_PROMPT: "1",
      GCM_INTERACTIVE: "always",
    });
    assert.equal(overridden.GIT_TERMINAL_PROMPT, "1");
    assert.equal(overridden.GCM_INTERACTIVE, "always");

    // Plain shallow-cloned env objects on Windows must respect case-insensitive caller keys
    const winLower = withNonInteractiveGitEnv(
      { git_terminal_prompt: "1", gcm_interactive: "auto" },
      "win32",
    );
    assert.equal(winLower.git_terminal_prompt, "1");
    assert.equal(winLower.gcm_interactive, "auto");
    assert.equal(winLower.GIT_TERMINAL_PROMPT, undefined);
    assert.equal(winLower.GCM_INTERACTIVE, undefined);

    const posixLower = withNonInteractiveGitEnv(
      { git_terminal_prompt: "1", gcm_interactive: "auto" },
      "linux",
    );
    assert.equal(posixLower.GIT_TERMINAL_PROMPT, "0");
    assert.equal(posixLower.GCM_INTERACTIVE, "never");

    const prevPrompt = process.env.GIT_TERMINAL_PROMPT;
    const prevGcm = process.env.GCM_INTERACTIVE;
    try {
      delete process.env.GIT_TERMINAL_PROMPT;
      delete process.env.GCM_INTERACTIVE;
      const defaultRes = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "git-env-default",
            command: `${nodeBin} -e "console.log(process.env.GIT_TERMINAL_PROMPT, process.env.GCM_INTERACTIVE)"`,
          },
        ],
      });
      assert.equal(defaultRes.isError, false);
      assert.match(defaultRes.text, /\b0 never\b/);

      process.env.GIT_TERMINAL_PROMPT = "1";
      process.env.GCM_INTERACTIVE = "auto";
      const overrideRes = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "git-env-override",
            command: `${nodeBin} -e "console.log(process.env.GIT_TERMINAL_PROMPT, process.env.GCM_INTERACTIVE)"`,
          },
        ],
      });
      assert.equal(overrideRes.isError, false);
      assert.match(overrideRes.text, /\b1 auto\b/);
    } finally {
      if (prevPrompt === undefined) delete process.env.GIT_TERMINAL_PROMPT;
      else process.env.GIT_TERMINAL_PROMPT = prevPrompt;
      if (prevGcm === undefined) delete process.env.GCM_INTERACTIVE;
      else process.env.GCM_INTERACTIVE = prevGcm;
    }
  });

  it("surfaces OOM/fatal exit codes and POSIX signal names in run_checks output", async () => {
    const compactRes = await runChecks({
      outputMode: "compact",
      commands: [
        {
          name: "oom-exit-137",
          command: `${nodeBin} -e "process.exit(137)"`,
        },
      ],
    });
    assert.equal(compactRes.isError, false);
    assert.match(compactRes.text, /FAIL \(exit 137 \/ SIGKILL - possible OOM\)/);
    assert.match(compactRes.text, /Terminated \(exit 137 \/ SIGKILL - possible OOM\)/);

    const fullRes = await runChecks({
      outputMode: "full",
      commands: [
        {
          name: "segv-exit-139",
          command: `${nodeBin} -e "process.exit(139)"`,
        },
      ],
    });
    assert.equal(fullRes.isError, false);
    assert.match(fullRes.text, /\[FAIL \(exit 139 \/ SIGSEGV - segmentation fault\)\]/);

    if (process.platform !== "win32") {
      const sigRes = await runChecks({
        outputMode: "compact",
        commands: [
          {
            name: "direct-sigkill",
            command: `exec ${nodeBin} -e "process.kill(process.pid, 'SIGKILL')"`,
          },
        ],
      });
      assert.equal(sigRes.isError, false);
      assert.match(sigRes.text, /FAIL \(SIGKILL - possible OOM\)/);
      assert.match(sigRes.text, /Terminated by SIGKILL - possible OOM/);
    }
  });

  it("appends a parseable 1-line Example JSON on validation errors", async () => {
    const emptyRes = await runChecks({ commands: [] });
    assert.equal(emptyRes.isError, true);
    const match = emptyRes.text.match(/\nExample: (\{.*\})$/);
    assert.ok(match, emptyRes.text);
    assert.ok(Array.isArray(JSON.parse(match[1]!).commands));

    const missingCmd = await runChecks({ commands: [{ command: "   " }] });
    assert.equal(missingCmd.isError, true);
    assert.match(missingCmd.text, /\nExample: \{"commands":/);
  });

  it("extracts standalone explicit Windows powershell/pwsh -Command wrappers while preserving outer chains and custom flags", () => {
    assert.deepEqual(
      extractExplicitWindowsPowerShellInvocation(
        'powershell -Command "Get-ChildItem | Select-Object -First 5"',
      ),
      {
        requestedBin: "powershell.exe",
        script: "Get-ChildItem | Select-Object -First 5",
      },
    );
    assert.deepEqual(
      extractExplicitWindowsPowerShellInvocation(
        "pwsh.exe -NoLogo -NoP -c 'git status; npm test'",
      ),
      {
        requestedBin: "pwsh",
        script: "git status; npm test",
      },
    );
    assert.deepEqual(
      extractExplicitWindowsPowerShellInvocation("powershell.exe -Command Get-Date"),
      {
        requestedBin: "powershell.exe",
        script: "Get-Date",
      },
    );

    const mustReturnNull = [
      'powershell -Command "git status" && echo done',
      'powershell -Command "Get-Date" | findstr 2026',
      'powershell -ExecutionPolicy Bypass -Command "git status"',
      "powershell -File build.ps1",
      "powershell -EncodedCommand Z2l0IHN0YXR1cw==",
      'powershell -WorkingDirectory C:\\repo -Command "git status"',
      'powershell -Command "echo %USERPROFILE%"',
      'powershell -Command "node -e \\"console.log(1)\\""',
      'powershell -Command "rg foo\\\\"',
      'powershell -Command "echo a\necho b"',
      'powershell -NoProfile\n-Command "Get-Date"',
      'powershell\r\n -Command "Get-Date"',
      "git status --short",
    ];
    for (const cmd of mustReturnNull) {
      assert.equal(
        extractExplicitWindowsPowerShellInvocation(cmd),
        null,
        `Expected null for: ${cmd}`,
      );
    }
  });

  it("deduplicates concurrent legacy powershell.exe path probes and caches null when absent", async () => {
    resetWindowsShellCache();
    try {
      await resolveWindowsPowerShell(async (bin) => bin === "pwsh");
      let legacyProbes = 0;
      const mockLegacyProbe = async (bin: "pwsh" | "powershell.exe") => {
        legacyProbes++;
        await new Promise((r) => setTimeout(r, 20));
        return bin === "powershell.exe"
          ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
          : null;
      };
      const [first, second] = await Promise.all([
        resolveExplicitWindowsPowerShellExecPath("powershell.exe", mockLegacyProbe),
        resolveExplicitWindowsPowerShellExecPath("powershell.exe", mockLegacyProbe),
      ]);
      assert.equal(
        first,
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      );
      assert.equal(second, first);
      assert.equal(legacyProbes, 1);

      const cached = await resolveExplicitWindowsPowerShellExecPath(
        "powershell.exe",
        mockLegacyProbe,
      );
      assert.equal(cached, first);
      assert.equal(legacyProbes, 1);

      resetWindowsShellCache();
      await resolveWindowsPowerShell(async (bin) => bin === "pwsh");
      let absentProbes = 0;
      const mockAbsentProbe = async () => {
        absentProbes++;
        return null;
      };
      assert.equal(
        await resolveExplicitWindowsPowerShellExecPath("powershell.exe", mockAbsentProbe),
        null,
      );
      assert.equal(
        await resolveExplicitWindowsPowerShellExecPath("powershell.exe", mockAbsentProbe),
        null,
      );
      assert.equal(absentProbes, 1);
    } finally {
      resetWindowsShellCache();
    }
  });

  it("appends a compact-mode tip when outputMode='full' truncates while passing commands emit stdout", async () => {
    const nodeBin = JSON.stringify(process.execPath);
    const prevSpill = process.env.AGY_FAST_SPILL;
    process.env.AGY_FAST_SPILL = "off";
    try {
      const res = await runChecks({
        outputMode: "full",
        maxChars: 900,
        commands: [
          {
            name: "verbose-pass",
            command: `${nodeBin} -e "for (let i = 0; i < 80; i++) console.log('PASS_LOG_LINE_' + i + '_' + 'x'.repeat(20))"`,
          },
          {
            name: "short-fail",
            command: `${nodeBin} -e "console.error('REAL_FAILURE_CAUSE'); process.exit(1)"`,
          },
        ],
      });
      assert.equal(res.isError, false);
      assert.ok(res.text.length <= 900, `Expected <= 900 chars, got ${res.text.length}`);
      assert.match(res.text, /Tip: omit outputMode \(defaults to "compact"\)/);

      // Passing command emitting only ANSI escape codes (normalized to "(no output)") must NOT trigger fullModeTip
      const ansiOnlyRes = await runChecks({
        outputMode: "full",
        maxChars: 900,
        commands: [
          {
            name: "ansi-only-pass",
            command: `${nodeBin} -e "process.stdout.write('\\x1b[2K\\r\\x1b[0m')"`,
          },
          {
            name: "verbose-fail",
            command: `${nodeBin} -e "for (let i = 0; i < 80; i++) console.error('FAIL_LOG_LINE_' + i + '_' + 'y'.repeat(20)); process.exit(1)"`,
          },
        ],
      });
      assert.equal(ansiOnlyRes.isError, false);
      assert.doesNotMatch(ansiOnlyRes.text, /Tip: omit outputMode/);
    } finally {
      if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
      else process.env.AGY_FAST_SPILL = prevSpill;
    }
  });

  it("extracts compact pass summaries, shrinks all-PASS overflow with spill footer, and enforces <= 8800B multibyte clamp", async () => {
    const loneSurrogateRe =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const spillFooterRe =
      /\n\.\.\. \[Full output saved: (.+?) \([^)]+\); inspect with read_file\(StartLine, EndLine\) or batch_search\]$/;
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-run-checks-"));
    const cacheDir = path.join(tmpDir, "cache");
    const prevCacheDir = process.env.AGY_FAST_CACHE_DIR;
    const prevSpill = process.env.AGY_FAST_SPILL;
    const prevGeminiHome = process.env.GEMINI_HOME;
    process.env.AGY_FAST_CACHE_DIR = cacheDir;
    delete process.env.AGY_FAST_SPILL;
    delete process.env.GEMINI_HOME;
    try {
      // 1. End-to-end node --test + SGR spinner + npm banner in compact mode (non-truncated -> no spill)
      // Use temp .mjs fixtures so Windows cmd.exe never alters backslash escapes or non-ASCII argv literals.
      const nodeTestScriptPath = path.join(tmpDir, "node-test-sim.mjs");
      await fs.writeFile(
        nodeTestScriptPath,
        [
          "process.stdout.write('> my-pkg@1.0.0 test\\n> node --test\\n');",
          "process.stdout.write('⠋ Running...\\r\\x1B[0m\\x1B[K\\n');",
          "process.stdout.write('✔ handles 0 errors (1.1ms)\\n');",
          "process.stdout.write('ℹ tests 48\\nℹ suites 0\\nℹ pass 48\\nℹ fail 0\\nℹ cancelled 0\\nℹ skipped 0\\nℹ todo 0\\nℹ duration_ms 95.4\\n');",
        ].join("\n"),
        "utf8",
      );
      const passSummaryRes = await runChecks({
        outputMode: "compact",
        commands: [{ name: "unit-tests", command: `${nodeBin} ${JSON.stringify(nodeTestScriptPath)}` }],
      });
      assert.equal(passSummaryRes.isError, false);
      assert.match(passSummaryRes.text, /\[PASS \d+ms\] unit-tests.*tests 48 \| pass 48 \| fail 0/);
      assert.doesNotMatch(passSummaryRes.text, /suites 0|my-pkg@1\.0\.0|Running\.\.\./);
      assert.doesNotMatch(passSummaryRes.text, /Full output saved:/);

      // 2. All-PASS short-summary overflow: individual summaries fit (< 300 chars), ONLY shrinkPassBlocks shrinks them -> MUST still trigger spill footer
      const shortPassScriptPath = path.join(tmpDir, "short-pass.mjs");
      await fs.writeFile(
        shortPassScriptPath,
        [
          "console.log('RAW_PASS_DETAIL_' + process.argv[2]);",
          "console.log('42 passed in 0.5s');",
        ].join("\n"),
        "utf8",
      );
      const longArgPad = "arg_".repeat(180);
      const allPassSpillRes = await runChecks({
        outputMode: "compact",
        maxChars: 8000,
        concurrency: 4,
        commands: Array.from({ length: 12 }, (_, i) => ({
          name: `suite-${String(i + 1).padStart(2, "0")}`,
          command: `${nodeBin} ${JSON.stringify(shortPassScriptPath)} id_${i + 1} ${longArgPad}`,
        })),
      });
      assert.equal(allPassSpillRes.isError, false);
      assert.ok(allPassSpillRes.text.length <= 8000, `got ${allPassSpillRes.text.length} chars`);
      assert.ok(
        Buffer.byteLength(allPassSpillRes.text, "utf8") <= 8_800,
        `Expected <= 8800B, got ${Buffer.byteLength(allPassSpillRes.text, "utf8")}B`,
      );
      assert.doesNotMatch(allPassSpillRes.text, /\[truncated: folded \d+ middle/);
      for (let i = 1; i <= 12; i++) {
        assert.match(
          allPassSpillRes.text,
          new RegExp(`^- \\[PASS \\d+ms\\] suite-${String(i).padStart(2, "0")}: 42 passed in 0\\.5s$`, "m"),
        );
      }
      const allPassSpillMatch = spillFooterRe.exec(allPassSpillRes.text);
      assert.ok(
        allPassSpillMatch,
        `Expected Full output saved spill footer on all-PASS shrink overflow:\n${allPassSpillRes.text}`,
      );
      const allPassSpillContent = await fs.readFile(allPassSpillMatch[1]!, "utf8");
      assert.match(allPassSpillContent, /RAW_PASS_DETAIL_id_1/);
      assert.match(allPassSpillContent, /RAW_PASS_DETAIL_id_12/);

      // 3. All-PASS batch exceeding 8800 UTF-8 bytes with CJK/emoji + long commands shrinks cleanly to 1-line summaries + spill footer
      const cjkPassScriptPath = path.join(tmpDir, "cjk-pass.mjs");
      await fs.writeFile(
        cjkPassScriptPath,
        "console.log('构建校验通过: ' + '中文测试🚀'.repeat(40) + ' passed');\n",
        "utf8",
      );
      const cmdPad = "pad_".repeat(120);
      const allPassOverflow = await runChecks({
        outputMode: "compact",
        maxChars: 8000,
        concurrency: 4,
        commands: Array.from({ length: 12 }, (_, i) => ({
          name: `套件-${String(i + 1).padStart(2, "0")}`,
          command: `${nodeBin} ${JSON.stringify(cjkPassScriptPath)} ${cmdPad}`,
        })),
      });
      assert.equal(allPassOverflow.isError, false);
      assert.ok(allPassOverflow.text.length <= 8000);
      assert.ok(
        Buffer.byteLength(allPassOverflow.text, "utf8") <= 8_800,
        `Expected <= 8800B, got ${Buffer.byteLength(allPassOverflow.text, "utf8")}B`,
      );
      assert.doesNotMatch(allPassOverflow.text, /\[truncated: folded \d+ middle/);
      assert.equal(loneSurrogateRe.test(allPassOverflow.text), false);
      assert.doesNotMatch(allPassOverflow.text, /\uFFFD/);
      assert.match(allPassOverflow.text, spillFooterRe);
      for (let i = 1; i <= 12; i++) {
        assert.match(
          allPassOverflow.text,
          new RegExp(`^- \\[PASS \\d+ms\\] 套件-${String(i).padStart(2, "0")}`, "m"),
        );
      }

      // 4. Adversarial failure with dense 4-byte emoji tail respects hard <= 8800B UTF-8 clamp AND preserves spill footer
      const emojiFailScriptPath = path.join(tmpDir, "emoji-fail.mjs");
      await fs.writeFile(
        emojiFailScriptPath,
        [
          "for (let i = 0; i < 60; i++) console.log('ascii neutral log ' + i + ' ' + 'a'.repeat(40));",
          "console.error('Error: ' + '🚀'.repeat(4000) + ' TAIL_END');",
          "process.exitCode = 1;",
        ].join("\n"),
        "utf8",
      );
      const emojiFailRes = await runChecks({
        outputMode: "compact",
        maxChars: 8000,
        commands: [{ name: "emoji-fail", command: `${nodeBin} ${JSON.stringify(emojiFailScriptPath)}` }],
      });
      assert.equal(emojiFailRes.isError, false);
      assert.ok(emojiFailRes.text.length <= 8000);
      assert.ok(
        Buffer.byteLength(emojiFailRes.text, "utf8") <= 8_800,
        `Expected <= 8800B, got ${Buffer.byteLength(emojiFailRes.text, "utf8")}B`,
      );
      assert.equal(loneSurrogateRe.test(emojiFailRes.text), false);
      assert.doesNotMatch(emojiFailRes.text, /\uFFFD/);
      const emojiSpillMatch = spillFooterRe.exec(emojiFailRes.text);
      assert.ok(
        emojiSpillMatch,
        `Expected Full output saved spill footer on dense emoji failure:\n${emojiFailRes.text.slice(-300)}`,
      );
      const emojiSpillContent = await fs.readFile(emojiSpillMatch[1]!, "utf8");
      assert.match(emojiSpillContent, /TAIL_END/);
    } finally {
      if (prevCacheDir === undefined) delete process.env.AGY_FAST_CACHE_DIR;
      else process.env.AGY_FAST_CACHE_DIR = prevCacheDir;
      if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
      else process.env.AGY_FAST_SPILL = prevSpill;
      if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
      else process.env.GEMINI_HOME = prevGeminiHome;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
