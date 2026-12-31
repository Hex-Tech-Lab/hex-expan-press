import type { RuleRegistrar } from "../domain/Rule";
import { Node, SyntaxKind } from "ts-morph";
import type { CatchClause, SourceFile } from "ts-morph";
import type { Finding, IRule } from "../engine";

function isTestFilePath(filePath: string): boolean {
  return /\.(test|spec)\.[jt]sx?$/.test(filePath) || filePath.includes("__tests__/");
}

export const AsyncWithoutAwaitRule: IRule = {
  name: "async-without-await-detector",
  check: (source: SourceFile) => {
    const findings: Finding[] = [];
    const filePath = source.getFilePath().replace(/\\/g, "/");

    source.forEachDescendant((node) => {
      if (Node.isFunctionDeclaration(node) || Node.isArrowFunction(node) || Node.isFunctionExpression(node)) {
        // Check if function is async
        const isAsync = node.getModifiers().some(m => m.getKind() === SyntaxKind.AsyncKeyword);
        if (isAsync) {
          // Check if body contains any await
          const body = Node.isBodyable(node) ? node.getBody() : undefined;

          if (body) {
            const bodyText = body.getText();
            const hasAwait = bodyText.includes('await ');

            if (!hasAwait) {
              // Get function name for better reporting
              const funcName = (Node.isNameable(node) ? node.getName() : undefined) || 'anonymous';
              findings.push({
                file: filePath,
                severity: "medium",
                title: `Code Quality: Redundant 'async' keyword (no await found)`,
                why: `Function '${funcName}' is marked async but contains no await expressions. This may indicate copy-paste or incomplete refactoring.`,
                fix: "Remove the 'async' keyword or add 'await' expression. If function returns a Promise, return it directly without 'async'."
              });
            }
          }
        }
      }
    });

    return findings;
  }
};

export const DeadCodeRule: IRule = {
  name: "dead-code-detector",
  check: (source: SourceFile) => {
    const findings: Finding[] = [];
    const filePath = source.getFilePath().replace(/\\/g, "/");

    source.forEachDescendant((node) => {
      // Detect unreachable if statements (always false conditions)
      if (Node.isIfStatement(node)) {
        const condition = node.getExpression();
        if (condition) {
          const condText = condition.getText().trim();
          // Check for obviously false conditions like !optionsSent when it's always true
          if (condText === 'false' || condText === '!true') {
            findings.push({
              file: filePath,
              severity: "medium",
              title: "Code Quality: Unreachable code block",
              why: "If condition is always false, the entire block is unreachable dead code.",
              fix: "Remove the unreachable if statement and its body."
            });
          }
        }
      }
    });

    return findings;
  }
};

export const VariableNamingRule: IRule = {
  name: "variable-naming-clarity",
  check: (source: SourceFile) => {
    const findings: Finding[] = [];
    const filePath = source.getFilePath().replace(/\\/g, "/");
    if (isTestFilePath(filePath)) return findings;

    source.forEachDescendant((node) => {
      if (Node.isVariableDeclaration(node) || Node.isParameterDeclaration(node)) {
        // Catch bindings like `catch (e)` are universal in TS/JS.
        if (Node.isVariableDeclaration(node) && Node.isCatchClause(node.getParent())) return;

        const nameNode = node.getNameNode();
        if (nameNode) {
          const name = nameNode.getText();

          // Flag single-letter variable names (except in loops, the discard name `_`, or narrow idiomatic scopes)
          if (name.length === 1 && !['i', 'j', 'x', 'y', '_'].includes(name)) {
            if (Node.isParameterDeclaration(node)) {
              const arrowFn = node.getParent();
              const callExpr = arrowFn?.getParent();
              if (Node.isArrowFunction(arrowFn) && !node.isRestParameter()) {
                const params = arrowFn.getParameters();
                const isIife =
                  (Node.isCallExpression(callExpr) && (callExpr.getExpression() as Node) === arrowFn) ||
                  (Node.isParenthesizedExpression(callExpr) && Node.isCallExpression(callExpr.getParent()));
                const isCallbackArg = Node.isCallExpression(callExpr) && callExpr.getArguments().includes(arrowFn);

                // Sole parameter of an inline callback arrow (`items.map((x) => ...)`, `useStore((s) => s.bar)`).
                if (params.length === 1 && isCallbackArg) return;
                // `.sort((a, b) => ...)` comparators and `(item, i) => ...` callbacks where 2nd param is loop index i/j/k.
                if (params.length === 2 && isCallbackArg) {
                  const calleeText = callExpr.getExpression().getText();
                  const secondName = params[1].getName();
                  if (calleeText.endsWith(".sort") && ['a', 'b'].includes(name)) return;
                  if (params[0] === node && ['i', 'j', 'k'].includes(secondName)) return;
                }
                // Concise single-expression arrow helper (e.g. `const hash = (s: string) => ...`).
                if (params.length === 1 && !Node.isBlock(arrowFn.getBody()) && !isIife) return;
              }
              // Tiny string/error helper (`maskProxy(s: string)`, `toError(e: unknown)`).
              const fn = node.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a));
              if (fn && ['s', 'e'].includes(name) && fn.getEndLineNumber() - fn.getStartLineNumber() <= 10) {
                return;
              }
            }

            if (Node.isVariableDeclaration(node)) {
              const init = node.getInitializer();
              // Uppercase math/settings constant (`const N = parseInt(...)`, `const T = loadTranscribeSettings()`).
              if (/^[A-Z]$/.test(name) && init && Node.isCallExpression(init)) return;

              // Short-lived local inside a function body (never module-level):
              // either inside a <=10-line helper (`readRegistryFile`, `anchorPageOf`, `ts`) or read only within 10 lines.
              const fn = node.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a));
              if (fn) {
                const fnLines = fn.getEndLineNumber() - fn.getStartLineNumber();
                const isCallOrCast = init && (Node.isCallExpression(init) || Node.isAwaitExpression(init) || Node.isAsExpression(init));
                if (fnLines <= 10 && (isCallOrCast || ['h', 'm', 's', 'v'].includes(name))) return;
                const block = node.getFirstAncestorByKind(SyntaxKind.Block);
                if (block) {
                  const declLine = node.getStartLineNumber();
                  const maxRefLine = block
                    .getDescendantsOfKind(SyntaxKind.Identifier)
                    .filter((id) => id.getText() === name)
                    .reduce((max, id) => Math.max(max, id.getStartLineNumber()), declLine);
                  if (maxRefLine - declLine <= (isCallOrCast ? 10 : 6)) return;
                }
              }
            }

            // Check if this is in a loop context
            let inLoop = false;
            let current: Node | undefined = node.getParent();
            while (current) {
              if (Node.isForStatement(current) || Node.isForInStatement(current) || Node.isForOfStatement(current) || Node.isWhileStatement(current)) {
                inLoop = true;
                break;
              }
              current = current.getParent();
            }

            if (!inLoop) {
              findings.push({
                file: filePath,
                severity: "low",
                title: `Code Quality: Unclear variable name '${name}'`,
                why: `Single-letter variable '${name}' outside of loop context is unclear. Makes code harder to understand.`,
                fix: `Rename to a descriptive name that explains the variable's purpose (e.g., '${name}' → 'question', 'error', etc.).`
              });
            }
          }
        }
      }
    });

    return findings;
  }
};

export const TimeoutCleanupRule: IRule = {
  name: "timeout-cleanup-enforcer",
  check: (source: SourceFile) => {
    const findings: Finding[] = [];
    const filePath = source.getFilePath().replace(/\\/g, "/");
    // qa-intel's own rule tests embed deliberately-bad example code as
    // TEMPLATE-LITERAL TEXT to feed to the rule under test (e.g.
    // wave9-new-rules.test.ts's `const code = \`const timerId = setTimeout(...)\`\`)
    // -- a plain source.getText() scan can't distinguish that from real
    // executable code in the test file itself (review finding, 2026-09-07).
    if (filePath.includes('/qa-intel/') && (filePath.includes('.test.') || filePath.includes('__tests__/'))) {
      return findings;
    }
    const text = source.getText();

    // Look for setTimeout/setInterval without corresponding cleanup
    if (text.includes('setTimeout') || text.includes('setInterval')) {
      const timerPattern = /const\s+(\w+)\s*=\s*(?:setTimeout|setInterval)\s*\(/g;
      const matches = text.matchAll(timerPattern);

      for (const match of matches) {
        const handleName = match[1];
        // Check if this handle is cleared anywhere
        const isClearedRegex = new RegExp(`clearTimeout\\(${handleName}\\)|clearInterval\\(${handleName}\\)`);
        if (!isClearedRegex.test(text)) {
          findings.push({
            file: filePath,
            severity: "medium",
            title: `Resource Leak: Timer handle '${handleName}' not cleared`,
            why: `Variable '${handleName}' holds a timeout/interval ID but is never cleared. This can cause memory leaks or unintended side effects.`,
            fix: `Add cleanup in finally block or useEffect cleanup: clearTimeout(${handleName}); or clearInterval(${handleName});`
          });
        }
      }
    }

    return findings;
  }
};

export const ImportOrderingRule: IRule = {
  name: "import-ordering-enforcer",
  check: (source: SourceFile) => {
    const findings: Finding[] = [];
    const filePath = source.getFilePath().replace(/\\/g, "/");
    if (isTestFilePath(filePath)) return findings;

    // Get all value imports (type-only imports have no runtime order or side-effect impact).
    const imports = source.getImportDeclarations().filter((imp) => !imp.isTypeOnly());
    if (imports.length < 2) return findings;

    // Enforce external packages before internal relative/alias imports so third-party polyfills/setup precede local modules.
    let sawInternal = false;
    for (const imp of imports) {
      const specifier = imp.getModuleSpecifierValue();
      const isInternal = specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('@/');
      if (isInternal) {
        sawInternal = true;
      } else if (sawInternal) {
        findings.push({
          file: filePath,
          severity: "low",
          title: "Code Quality: Import ordering violated",
          why: `External import '${specifier}' comes after internal module imports. External imports should precede internal imports.`,
          fix: "Move external package imports above internal ('./', '../', '@/') imports."
        });
        break;
      }
    }

    return findings;
  }
};

/** The nearest function that contains a node, or undefined at module level. */
function owningFunction(node: Node): Node | undefined {
  return node.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a));
}

/**
 * True when a catch clause handles the error without logging it: it rethrows the caught error or its message,
 * returns an error object carrying the caught error, or keeps the reason in a variable for a later throw.
 */
function handlesCaughtError(catchClause: CatchClause): boolean {
  const block = catchClause.getBlock();
  const nameNode = catchClause.getVariableDeclaration()?.getNameNode();
  const caught = nameNode && Node.isIdentifier(nameNode) ? nameNode.getText() : undefined;
  const mentionsCaught = (expr: Node | undefined): boolean =>
    expr !== undefined && caught !== undefined && expr.getDescendantsOfKind(SyntaxKind.Identifier).concat(Node.isIdentifier(expr) ? [expr] : [])
      .some((id) => id.getText() === caught);
  // A return or throw inside a nested callback leaves that callback, not the catch's own function, so it does not handle the error.
  const catchOwner = owningFunction(catchClause);
  const leavesCatchFunction = (n: Node): boolean => owningFunction(n) !== catchOwner;

  if (block.getDescendantsOfKind(SyntaxKind.ThrowStatement).some((t) => !leavesCatchFunction(t) && mentionsCaught(t.getExpression()))) return true;
  if (block.getDescendantsOfKind(SyntaxKind.ReturnStatement).some((r) => !leavesCatchFunction(r) && mentionsCaught(r.getExpression()))) return true;
  // A comment before a fallback return documents a swallowed error; it does not handle it, so it is not a case here.
  return block.getDescendantsOfKind(SyntaxKind.BinaryExpression).some((b) =>
    b.getOperatorToken().getKind() === SyntaxKind.EqualsToken && Node.isIdentifier(b.getLeft()) && mentionsCaught(b.getRight()));
}

function isBestEffortFsCleanup(catchClause: CatchClause): boolean {
  if (catchClause.getVariableDeclaration()) return false;
  const tryStmt = catchClause.getParent();
  if (!Node.isTryStatement(tryStmt)) return false;
  const tryStmts = tryStmt.getTryBlock().getStatements();
  return tryStmts.length === 1 && /\b(rmdirSync|unlinkSync|rmSync|closeSync)\s*\(/.test(tryStmts[0].getText());
}

function isFailClosedUrlParse(catchClause: CatchClause): boolean {
  const tryStmt = catchClause.getParent();
  if (!Node.isTryStatement(tryStmt)) return false;
  const tryStmts = tryStmt.getTryBlock().getStatements();
  const catchStmts = catchClause.getBlock().getStatements();
  return tryStmts.length === 1
    && /\bnew\s+URL\s*\(/.test(tryStmts[0].getText())
    && catchStmts.length === 1
    && /^return\s+(false|null|undefined)\s*;?$/.test(catchStmts[0].getText().trim());
}

/** Retry bookkeeping: an attempt counter, a backoff or delay, or a success/done flag. */
const RETRY_STATE_NAME = /attempt|retr|tries|backoff|delay|wait|sleep|succe|done/i;

/** The name a state update writes to: `attempt` in `attempt++`, `this.delay` in `this.delay *= 2`. */
function assignedStateName(target: Node | undefined): string | undefined {
  if (Node.isIdentifier(target)) return target.getText();
  if (Node.isPropertyAccessExpression(target)) return target.getName();
  return undefined;
}

/**
 * True when a catch's only statement advances retry state (`attempt++`, `delay *= 2`, `done = false`), so the catch
 * is the loop's retry path rather than a discarded error. Any other single statement, such as `cleanup()`, is not.
 */
function isRetryStateUpdate(statement: Node | undefined): boolean {
  if (!Node.isExpressionStatement(statement)) return false;
  const expr = statement.getExpression();
  if (Node.isBinaryExpression(expr)) {
    const op = expr.getOperatorToken().getKind();
    const assigns = [SyntaxKind.EqualsToken, SyntaxKind.PlusEqualsToken, SyntaxKind.MinusEqualsToken, SyntaxKind.AsteriskEqualsToken]
      .includes(op);
    const name = assignedStateName(expr.getLeft());
    return assigns && name !== undefined && RETRY_STATE_NAME.test(name);
  }
  if (Node.isPrefixUnaryExpression(expr) || Node.isPostfixUnaryExpression(expr)) {
    const name = assignedStateName(expr.getOperand());
    return name !== undefined && RETRY_STATE_NAME.test(name);
  }
  return false;
}

function isRetryLoopWithTerminalThrow(catchClause: CatchClause): boolean {
  const loop = catchClause.getFirstAncestor((a) =>
    Node.isForStatement(a) || Node.isWhileStatement(a) || Node.isDoStatement(a)
  );
  if (!loop) return false;
  const fn = owningFunction(catchClause);
  if (!fn) return false;
  const catchStmts = catchClause.getBlock().getStatements();
  if (catchStmts.length !== 1 || !isRetryStateUpdate(catchStmts[0])) return false;
  // The terminal throw must belong to the same function as the loop, not to a nested callback.
  return fn.getDescendantsOfKind(SyntaxKind.ThrowStatement).some((t) => t.getStart() > loop.getEnd() && owningFunction(t) === fn);
}

// The project's fault reporters: each writes a console line and sends the error to Sentry (payments/src/fault_reporter.ts and
// web/src/lib/auth-faults.ts), so a catch that calls one is observed. reportUnlessVisitorRejection is left out: it may stay silent.
const FAULT_REPORTERS = new Set(['reportPaymentFault', 'reportAuthFault', 'reportReviewFault']);

export const ErrorObservabilityRule: IRule = {
  name: "error-observability-enforcer",
  check: (source: SourceFile) => {
    const findings: Finding[] = [];
    const filePath = source.getFilePath().replace(/\\/g, "/");
    if (isTestFilePath(filePath)) return findings;

    source.forEachDescendant((node) => {
      // Look for catch blocks without logging/Sentry
      if (Node.isCatchClause(node)) {
        const block = node.getBlock();
        if (block) {
          const bodyText = block.getText();
          const trimmed = bodyText.trim();
          const statements = block.getStatements();
          const innerText = trimmed.replace(/^\{/, '').replace(/\}$/, '').trim();
          const isTrulyEmpty = trimmed === '{}' || trimmed === '{ }';
          const isCommentOnlyUnbound = !node.getVariableDeclaration()
            && statements.length === 0
            && innerText.length > 0
            && (innerText.startsWith('//') || /^\/\*[\s\S]*\*\/$/.test(innerText));

          // Observability must be a real call. A substring test over the raw body let a comment or a string
          // such as "Sentry. unavailable" silence the rule on a catch that swallows the error.
          const hasObservability = block.getDescendantsOfKind(SyntaxKind.CallExpression).some((call) => {
            const callee = call.getExpression().getText();
            // Only the bare imported name of a fault reporter counts: a suffix test let notReportPaymentFault() or service.reportPaymentFault() silence the rule (cubic, PR 170).
            return callee.includes('console.') || callee.includes('Sentry.') || callee.includes('logger.') || FAULT_REPORTERS.has(callee);
          });

          if (
            !isTrulyEmpty &&
            !isCommentOnlyUnbound &&
            !hasObservability &&
            !handlesCaughtError(node) &&
            !isFailClosedUrlParse(node) &&
            !isRetryLoopWithTerminalThrow(node)
          ) {
            findings.push({
              file: filePath,
              severity: "medium",
              title: "Observability: Catch block without error logging",
              why: "Error is caught but not logged, making debugging difficult.",
              fix: "Add error logging: console.error('[context]', error); or Sentry.captureException(error);"
            });
          }
        }
      }

      // Look for try-catch-ignore patterns
      if (Node.isTryStatement(node)) {
        const catchClause = node.getCatchClause();
        if (catchClause && !isBestEffortFsCleanup(catchClause)) {
          const block = catchClause.getBlock();
          if (block) {
            const catchBody = block.getText();
            // Empty catch
            if (catchBody.trim() === '{}' || catchBody.trim() === '{ }') {
              findings.push({
                file: filePath,
                severity: "high",
                title: "Observability: Empty catch block (silent failure)",
                why: "Error is swallowed silently with no logging. Production issues will be invisible.",
                fix: "Log the error or re-throw: catch (e) { console.error('[context]', e); throw e; }"
              });
            }
          }
        }
      }
    });

    return findings;
  }
};

// WAVE 10 rules (2026-09-11): mined from a retrospective sweep of 62 external
// review findings (Cubic/CodeRabbit/Sourcery) across 58 merged PRs, grouped
// into recurring bug classes. See docs/qa-intel/RETRO_WAVE_FINDINGS_2026-09-11.md
// for the full inventory and docs/qa-intel/RULESET_LESSONS_LEDGER.md for the
// per-rule inference notes. These three classes recurred (5, 5, 2 occurrences)
// and had no existing rule coverage.

export const ErrorNormalizationRule: IRule = {
  name: "error-normalization-enforcer",
  check: (source: SourceFile) => {
    const findings: Finding[] = [];
    const filePath = source.getFilePath().replace(/\\/g, "/");

    source.forEachDescendant((node) => {
      if (!Node.isCatchClause(node)) return;
      const param = node.getVariableDeclaration();
      if (!param) return;
      const caughtName = param.getName();
      const block = node.getBlock();
      if (!block) return;
      const bodyText = block.getText();

      // Only care about catch bodies that actually forward the caught value
      // somewhere observable (Sentry, console, thrown, or a template string).
      const forwardsRaw =
        new RegExp(`Sentry\\.[a-zA-Z]+\\(\\s*${caughtName}\\b`).test(bodyText) ||
        new RegExp(`console\\.[a-zA-Z]+\\([^)]*\\$\\{${caughtName}\\}`).test(bodyText) ||
        new RegExp(`throw\\s+${caughtName}\\b`).test(bodyText);

      if (!forwardsRaw) return;

      // A normalization guard looks like `X instanceof Error` (or `*Error` subclass) or
      // `String(X)` / `X.message` / `(X as Error).message` appearing anywhere in the block.
      const isNormalized =
        new RegExp(`\\b${caughtName}\\s+instanceof\\s+[A-Z][A-Za-z0-9_]*Error\\b`).test(bodyText) ||
        new RegExp(`String\\(\\s*${caughtName}\\s*\\)`).test(bodyText) ||
        new RegExp(`(?:\\b${caughtName}|\\(\\s*${caughtName}\\s+as\\s+[^)]+\\))\\??\\.(?:message|stack)\\b`).test(bodyText);

      if (!isNormalized) {
        findings.push({
          file: filePath,
          severity: "medium",
          title: `Code Quality: Catch variable '${caughtName}' forwarded without normalization`,
          why: `'${caughtName}' is caught as 'unknown' and passed to Sentry/console/rethrow without an 'instanceof Error' guard or 'String()' coercion. Non-Error throws (strings, objects) render as '[object Object]' or lose their stack trace. (2026-09-11, mined from PR #268/#234 external review findings.)`,
          fix: `Normalize before forwarding: const message = ${caughtName} instanceof Error ? ${caughtName}.message : String(${caughtName});`
        });
      }
    });

    return findings;
  }
};

export const NumberCoercionGuardRule: IRule = {
  name: "number-coercion-guard",
  check: (source: SourceFile) => {
    const findings: Finding[] = [];
    const filePath = source.getFilePath().replace(/\\/g, "/");
    if (isTestFilePath(filePath)) return findings;

    source.forEachDescendant((node) => {
      if (!Node.isCallExpression(node)) return;
      const expr = node.getExpression();
      if (!Node.isIdentifier(expr) || expr.getText() !== "Number") return;

      const args = node.getArguments();
      if (args.length !== 1) return;
      const arg = args[0];
      const argText = arg.getText();

      // Skip obviously-safe cases: numeric/string literals, or an argument defaulted with `?? <literal|Infinity>`
      if (Node.isNumericLiteral(arg) || Node.isStringLiteral(arg)) return;
      if (
        Node.isBinaryExpression(arg) &&
        arg.getOperatorToken().getKind() === SyntaxKind.QuestionQuestionToken &&
        (Node.isStringLiteral(arg.getRight()) || Node.isNumericLiteral(arg.getRight()) || arg.getRight().getText() === "Infinity")
      ) {
        return;
      }

      // A direct `|| fallback` on the Number() result is an explicit default, so it is not silent.
      const parent = node.getParent();
      if (Node.isBinaryExpression(parent) && parent.getLeft() === node && parent.getOperatorToken().getKind() === SyntaxKind.BarBarToken) {
        return;
      }
      // Finiteness checks AFTER the conversion (`isNaN(Number(x))`, `Number.isFinite(n)`) do not catch the silent 0:
      // Number(null) and Number("") are 0, which is finite, an integer, and not NaN. Only a guard on the argument
      // BEFORE the conversion (checked below) makes the coercion safe.

      const enclosingStatement = node.getFirstAncestor((a) =>
        Node.isVariableStatement(a) || Node.isExpressionStatement(a) || Node.isReturnStatement(a) || Node.isIfStatement(a)
      );
      const context = (enclosingStatement ?? node).getText();
      const hasGuard =
        context.includes(`typeof ${argText}`) ||
        context.includes(`${argText} != null`) ||
        context.includes(`${argText} !== null`) ||
        context.includes(`${argText} ??`) ||
        context.includes(`${argText} ?.`);

      if (!hasGuard) {
        findings.push({
          file: filePath,
          severity: "medium",
          title: `Code Quality: Unguarded 'Number(${argText})' coercion`,
          why: `'Number(null)' silently returns 0 and 'Number(undefined)' returns NaN — both pass a naive range check and produce silent wrong behavior instead of a visible error. External data (API responses, DB columns, registry values) should be type-narrowed before coercion. (2026-09-11, mined from PR #268 external review findings: a null highlight offset silently became 0 instead of its intended 2.5s fallback.)`,
          fix: `Guard first: typeof ${argText} === 'number' || typeof ${argText} === 'string' ? Number(${argText}) : fallback`
        });
      }
    });

    return findings;
  }
};

export const UnregisteredRuleExportRule: IRule = {
  name: "unregistered-rule-export-detector",
  allowSelfAnalysis: true,
  check: (source: SourceFile) => {
    const findings: Finding[] = [];
    const filePath = source.getFilePath().replace(/\\/g, "/");

    // Only applicable to files inside scripts/qa-intel/engine/rules/ that
    // both export an IRule-typed const AND define a register*Rules function
    // — this is the exact shape of the 2026-09-07 incident where
    // AuthorizationRegexBypassRule was exported but never passed to
    // e.addRule(...) in registerSecurityRules, so it silently never ran.
    // Matches with or without a leading directory, so relative and absolute paths are both audited.
    if (!/(^|\/)scripts\/qa-intel\/engine\/rules\//.test(filePath)) return findings;

    const ruleConstNames: string[] = [];
    source.forEachDescendant((node) => {
      if (!Node.isVariableDeclaration(node)) return;
      const typeNode = node.getTypeNode();
      if (typeNode?.getText() !== "IRule") return;
      ruleConstNames.push(node.getName());
    });

    if (ruleConstNames.length === 0) return findings;

    const registerFn = source.getFunctions().find((fn) => /^register[A-Za-z]*Rules$/.test(fn.getName() ?? ""));
    if (!registerFn) return findings; // this file doesn't define a registrar — nothing to check

    const registerBody = registerFn.getBodyText() ?? "";

    for (const ruleName of ruleConstNames) {
      const isRegistered = new RegExp(`addRule\\(\\s*${ruleName}\\b`).test(registerBody);
      if (!isRegistered) {
        findings.push({
          file: filePath,
          severity: "high",
          title: `Code Quality: Rule '${ruleName}' exported but not registered`,
          why: `'${ruleName}' is defined as an IRule in this file, but '${registerFn.getName()}' never calls 'e.addRule(${ruleName})'. The rule is dead code — it will never run against any PR. (2026-09-11, mined from the real 2026-09-07 incident: AuthorizationRegexBypassRule shipped unregistered and a live auth bypass went undetected.)`,
          fix: `Add 'e.addRule(${ruleName});' inside '${registerFn.getName()}'.`
        });
      }
    }

    return findings;
  }
};

/**
 * Register all quality-related rules with the QA-Intel engine.
 * Includes rules for async/await clarity, dead code detection, naming, timeouts,
 * import ordering, error observability, error normalization, number coercion
 * guards, and unregistered-rule detection (WAVE 10, 2026-09-11).
 * @param engine - The QA-Intel engine instance
 */
export function registerQualityRules(engine: unknown) {
  const e = engine as RuleRegistrar;
  e.addRule(AsyncWithoutAwaitRule);
  e.addRule(DeadCodeRule);
  e.addRule(VariableNamingRule);
  e.addRule(TimeoutCleanupRule);
  e.addRule(ImportOrderingRule);
  e.addRule(ErrorObservabilityRule);
  e.addRule(ErrorNormalizationRule);
  e.addRule(NumberCoercionGuardRule);
  e.addRule(UnregisteredRuleExportRule);
}
