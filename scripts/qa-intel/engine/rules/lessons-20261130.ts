import { Node } from "ts-morph";
import type { SourceFile } from "ts-morph";
import type { Finding } from "../domain/Finding";
import type { Rule, RuleContext } from "../domain/Rule";
import { normalizePosixPath } from "../infra/PosixPath";

/**
 * Lessons from the 2026-11-30 classification pass (JEV choice + noul over the
 * PR #128-#131 and #162-#166 bot reviews and the 25-29 Nov THOS entries).
 *
 * Each rule is a precise, syntactic detector with a documented known gap.
 * Precision is the priority: a rule that cries wolf gets ignored.
 */

/**
 * True when the expression is a regex literal, or an identifier whose declaration
 * is initialised with a regex literal. Only these receivers make `.source` valid.
 */
function isKnownRegExp(expr: Node): boolean {
  if (Node.isParenthesizedExpression(expr)) return isKnownRegExp(expr.getExpression());
  if (Node.isRegularExpressionLiteral(expr)) return true;
  if (Node.isIdentifier(expr)) {
    return (expr.getSymbol()?.getDeclarations() ?? []).some(
      (decl) =>
        Node.isVariableDeclaration(decl) &&
        (decl.getInitializer() ? Node.isRegularExpressionLiteral(decl.getInitializer()!) : false),
    );
  }
  return false;
}

/**
 * PR #129 (cubic P2, sourcery): a regex built at runtime from a value that
 * is not a literal throws `SyntaxError` on a malformed pattern. When the
 * pattern comes from config (e.g. `storeSignalRegex`), one bad entry aborts
 * the whole scan. Flags `new RegExp(<non-literal>)` that is not inside a
 * `try` block. Gap: does not follow the value into a helper that wraps it.
 */
export const RegExpCtorUnguardedRule: Rule = {
  name: "regexp-ctor-unguarded",
  scope: "file",
  check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
    const findings: Finding[] = [];
    const filePath = normalizePosixPath(ctx.filePath);

    source.forEachDescendant((node) => {
      if (!Node.isNewExpression(node)) return;
      if (node.getExpression().getText() !== "RegExp") return;
      const arg = node.getArguments()[0];
      if (!arg) return;
      // Narrowed to config-sourced values (property access such as settings.storeSignalRegex).
      // Plain identifiers were 49 repo hits, mostly safe escaped patterns: precision first.
      if (!Node.isPropertyAccessExpression(arg)) return;
      // RegExp.source is a valid pattern only when the receiver is a RegExp. A .source read
      // from a config object is not, so it is checked like any other value (audit F6).
      if (arg.getName() === "source" && isKnownRegExp(arg.getExpression())) return;
      // Exempt only inside an enclosing try block that has a catch clause. try/finally with no
      // catch lets the SyntaxError escape, so it is not a guard.
      const caught = node.getAncestors().some((a) => {
        if (!Node.isTryStatement(a) || a.getCatchClause() === undefined) return false;
        const block = a.getTryBlock();
        return block.getPos() <= node.getPos() && node.getEnd() <= block.getEnd();
      });
      if (caught) return;
      findings.push({
        file: filePath,
        severity: "medium",
        title: "RegExp built from a non-literal outside try/catch",
        why: "A malformed runtime pattern throws SyntaxError and aborts the caller. When the pattern is config-supplied, one bad entry stops the whole run (PR #129, PR #130).",
        fix: "Wrap the constructor in try/catch and record the bad pattern as a finding, or validate it once at config load.",
      });
    });
    return findings;
  },
};

/**
 * The text that can exempt a comparison: the comparison plus its enclosing `&&`
 * chain and parentheses. An `||` ends the walk: `a || FLAG` does not gate `a`, so
 * the flag cannot exempt it. The enclosing statement is never read, so a body that
 * mentions localhost cannot exempt a protocol check (2026-12-01, audit F1).
 */
function isOptInConjunct(node: Node): boolean {
  let root: Node = node;
  for (;;) {
    const parent = root.getParent();
    if (!parent) break;
    const andChain = Node.isBinaryExpression(parent) && parent.getOperatorToken().getText() === "&&";
    if (andChain || Node.isParenthesizedExpression(parent)) {
      root = parent;
      continue;
    }
    break;
  }
  const conjuncts: Node[] = [];
  const collect = (n: Node): void => {
    if (Node.isParenthesizedExpression(n)) return collect(n.getExpression());
    if (Node.isBinaryExpression(n) && n.getOperatorToken().getText() === "&&") {
      collect(n.getLeft());
      collect(n.getRight());
      return;
    }
    conjuncts.push(n);
  };
  collect(root);
  // The flag counts only as a whole conjunct: a bare name, a property access, or a
  // comparison against the literal "true" (`FLAG === "true"` or `FLAG !== "true"`, both
  // fail-closed guards). A comparison against "false" never exempts: `FLAG === "false"`
  // accepts http: while the opt-in is off. A negation (`!FLAG`) never exempts, because
  // whether it guards or accepts depends on control flow the rule does not read. An `||`
  // group (`(x || FLAG)`) never exempts.
  const COMPARISON_OPS = ["===", "==", "!==", "!="];
  return conjuncts.some((c) => {
    if (!OPT_IN_FLAG.test(c.getText())) return false;
    if (Node.isIdentifier(c) || Node.isPropertyAccessExpression(c)) return true;
    return (
      Node.isBinaryExpression(c) &&
      COMPARISON_OPS.includes(c.getOperatorToken().getText()) &&
      [c.getLeft(), c.getRight()].some(
        (side) =>
          Node.isTrueLiteral(side) ||
          ((Node.isStringLiteral(side) || Node.isNoSubstitutionTemplateLiteral(side)) &&
            side.getLiteralText() === "true"),
      )
    );
  });
}

/**
 * The only exemption is a named, explicit insecure opt-in (for example
 * R2_ALLOW_INSECURE_HTTP), and only inside an && chain. A loopback check is not an
 * exemption: a text match cannot prove it restricts the scheme. Loopback dev
 * exceptions are recorded in .qa-intel/baseline.json with a reason.
 */
// The lookbehinds refuse the opposite names, DISALLOW_INSECURE and disallowInsecure.
const OPT_IN_FLAG = /(?<!DIS)ALLOW_INSECURE|(?<!dis)allowInsecure/;

/**
 * PR #130 (sourcery High, cubic P2): an endpoint protocol allowlist that
 * accepts `"http:"` lets a secret-bearing request go out in plaintext.
 * Flags `=== "http:"` and `.includes("http:")`, which are the accept shapes.
 * Exempt: only a named, explicit insecure opt-in (OPT_IN_FLAG) that is a direct conjunct
 * of the enclosing && chain. A loopback check is not an exemption; loopback dev
 * exceptions (upload_sample_release.ts) are baseline entries with a reason.
 * The other operand must be an identifier or property access, so a rule that
 * merely contains the literal in a comparison against a call is not flagged.
 * A rejection (`!== "https:"`) is correct and is not flagged. Gap: does not
 * judge whether the request carries credentials; a bare `=== "http:"` in a
 * non-network helper is still reported and must be reviewed.
 */
export const HttpSchemeAcceptRule: Rule = {
  name: "http-scheme-accepted",
  scope: "file",
  check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
    const findings: Finding[] = [];
    const filePath = normalizePosixPath(ctx.filePath);

    const isHttpLiteral = (n: Node) =>
      (Node.isStringLiteral(n) || Node.isNoSubstitutionTemplateLiteral(n)) &&
      n.getLiteralText() === "http:";

    source.forEachDescendant((node) => {
      if (Node.isBinaryExpression(node)) {
        const op = node.getOperatorToken().getText();
        if (op !== "===" && op !== "==") return;
        const other = isHttpLiteral(node.getLeft()) ? node.getRight() : node.getLeft();
        const protocolLike = Node.isIdentifier(other) || Node.isPropertyAccessExpression(other);
        const optInGuarded = isOptInConjunct(node);
        if (protocolLike && !optInGuarded && (isHttpLiteral(node.getLeft()) || isHttpLiteral(node.getRight()))) {
          findings.push({
            file: filePath,
            severity: "high",
            title: "Plaintext http: accepted by a protocol check",
            why: "Accepting http: lets a request that carries credentials or tokens travel unencrypted (PR #130 cubic P2, sourcery High).",
            fix: "Allow only https: for endpoints that carry secrets. Reject http: with !== and fail closed.",
          });
        }
        return;
      }
      if (Node.isCallExpression(node)) {
        const expr = node.getExpression();
        if (!Node.isPropertyAccessExpression(expr)) return;
        if (expr.getName() !== "includes") return;
        const first = node.getArguments()[0];
        const receiver = expr.getExpression();
        const arrayHasHttp =
          Node.isArrayLiteralExpression(receiver) &&
          receiver.getElements().some((el) => isHttpLiteral(el));
        if ((first && isHttpLiteral(first)) || arrayHasHttp) {
          findings.push({
            file: filePath,
            severity: "high",
            title: "Plaintext http: accepted by an allowlist includes()",
            why: "An allowlist that contains http: accepts plaintext endpoints (PR #130).",
            fix: "Remove http: from the allowlist. Keep https: only for secret-bearing endpoints.",
          });
        }
      }
    });
    return findings;
  },
};

/**
 * PR #129 (cubic P2): a catch block whose only statement is `return []`
 * turns a failure into a clean empty result, so a crashed check looks like a
 * pass. Flags a catch clause whose entire body is a bare `return []`.
 * Gap: a catch that logs and then returns [] is not flagged (it is observable).
 */
export const CatchReturnsEmptyRule: Rule = {
  name: "catch-returns-empty",
  scope: "file",
  check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
    const findings: Finding[] = [];
    const filePath = normalizePosixPath(ctx.filePath);

    source.forEachDescendant((node) => {
      if (!Node.isTryStatement(node)) return;
      const clause = node.getCatchClause();
      if (!clause) return;
      const stmts = clause.getBlock().getStatements();
      if (stmts.length !== 1) return;
      const only = stmts[0];
      if (!Node.isReturnStatement(only)) return;
      const value = only.getExpression();
      if (!value || !Node.isArrayLiteralExpression(value) || value.getElements().length !== 0) return;
      findings.push({
        file: filePath,
        severity: "medium",
        title: "catch swallows the error and returns an empty array",
        why: "The failure becomes a clean empty result, so a crashed check reads as a pass (PR #129 cubic P2).",
        fix: "Record the failure (log plus counted error) before returning, or rethrow.",
      });
    });
    return findings;
  },
};
