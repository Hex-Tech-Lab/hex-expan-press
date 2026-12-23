import { Node, SyntaxKind, VariableDeclarationKind } from "ts-morph";
import type { SourceFile } from "ts-morph";
import type { Finding } from "../domain/Finding";
import type { Rule, RuleContext } from "../domain/Rule";
import { matchOf } from "../domain/match";
import { normalizePosixPath } from "../infra/PosixPath";

/**
 * Lessons from the 2026-11-30 classification pass (JEV choice + noul over the
 * PR #128-#131 and #162-#166 bot reviews and the 25-29 Nov THOS entries).
 *
 * Each rule is a precise, syntactic detector with a documented known gap.
 * Precision is the priority: a rule that cries wolf gets ignored.
 */

/**
 * The identity of the whole statement around a check: for a guard, its condition and what it does. Text outside the statement,
 * such as the definition of a flag it reads, is not part of it.
 */
function enclosingStatementMatch(node: Node): string {
  return matchOf((node.getFirstAncestor((a) => Node.isStatement(a)) ?? node).getText());
}

/** True for a regex literal, with or without parentheses around it. */
function isRegExpLiteral(expr: Node | undefined): boolean {
  let inner = expr;
  while (inner !== undefined && Node.isParenthesizedExpression(inner)) inner = inner.getExpression();
  return inner !== undefined && Node.isRegularExpressionLiteral(inner);
}

/**
 * True when the expression is a regex literal, or a single immutable (`const`) binding
 * initialised with a regex literal. Only these receivers make `.source` valid.
 */
function isKnownRegExp(expr: Node): boolean {
  if (Node.isParenthesizedExpression(expr)) return isKnownRegExp(expr.getExpression());
  if (Node.isRegularExpressionLiteral(expr)) return true;
  if (Node.isIdentifier(expr)) {
    const decls = expr.getSymbol()?.getDeclarations() ?? [];
    if (decls.length !== 1) return false;
    const decl = decls[0];
    if (!Node.isVariableDeclaration(decl)) return false;
    const list = decl.getParent();
    return (
      Node.isVariableDeclarationList(list) &&
      list.getDeclarationKind() === VariableDeclarationKind.Const &&
      isRegExpLiteral(decl.getInitializer())
    );
  }
  return false;
}

/**
 * PR #129 (cubic P2, sourcery): a regex built at runtime from a value that
 * is not a literal throws `SyntaxError` on a malformed pattern. When the
 * pattern comes from config (e.g. `storeSignalRegex`), one bad entry aborts
 * the whole scan. Flags `new RegExp(<object.property>)` that is not inside a
 * `try` block with a catch. Gaps: a plain identifier (`new RegExp(pattern)`) is not
 * flagged, and the value is not followed into a helper that wraps it.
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
      // The search stops at the nearest deferred boundary: a function body or an instance-field
      // initializer runs later, after the try has ended. Static fields and computed property names run
      // during class evaluation, so the enclosing try still covers them.
      // A callback that runs at once, such as one passed to map, is reported too although the catch does cover it.
      const isDeferredBoundary = (ancestor: Node): boolean => {
        if (Node.isFunctionLikeDeclaration(ancestor) || Node.isFunctionExpression(ancestor)) {
          if (Node.isPropertyNamed(ancestor)) {
            const name = ancestor.getNameNode();
            if (name.getKind() === SyntaxKind.ComputedPropertyName && name.getPos() <= node.getPos() && node.getEnd() <= name.getEnd()) {
              return false;
            }
          }
          return true;
        }
        if (!Node.isPropertyDeclaration(ancestor) || ancestor.isStatic()) return false;
        const init = ancestor.getInitializer();
        return init !== undefined && init.getPos() <= node.getPos() && node.getEnd() <= init.getEnd();
      };
      const ancestors = node.getAncestors();
      const boundary = ancestors.findIndex(isDeferredBoundary);
      const caught = (boundary === -1 ? ancestors : ancestors.slice(0, boundary)).some((a) => {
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
 * PR #130 (sourcery High, cubic P2): an endpoint protocol allowlist that
 * accepts `"http:"` lets a secret-bearing request go out in plaintext.
 * Flags `=== "http:"` and `.includes("http:")`, which are the accept shapes.
 * There is no exemption in code, not even for a named opt-in such as R2_ALLOW_INSECURE_HTTP:
 * whether a flag really guards the request depends on control flow, and every attempt to read
 * that from the syntax could be bypassed. A reviewed exception (an explicit opt-in guard, a
 * loopback development host) is an entry in .qa-intel/baseline.json with a reason.
 * The other operand must be an identifier or property access, so a rule that
 * merely contains the literal in a comparison against a call is not flagged.
 * A rejection (`!== "https:"`) is correct and is not flagged. Gap: does not
 * judge whether the request carries credentials; a bare `=== "http:"` in a
 * non-network helper is still reported and must be reviewed.
 * Further gaps: an allowlist held in a named constant (`ALLOWED.includes(p)`), and a
 * `switch` with `case "http:"`, are not flagged.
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
        if (protocolLike && (isHttpLiteral(node.getLeft()) || isHttpLiteral(node.getRight()))) {
          findings.push({
            file: filePath,
            severity: "high",
            title: "Plaintext http: accepted by a protocol check",
            why: "Accepting http: lets a request that carries credentials or tokens travel unencrypted (PR #130 cubic P2, sourcery High).",
            fix: "Allow only https: for endpoints that carry secrets. Reject http: with !== and fail closed.",
            match: enclosingStatementMatch(node),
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
            match: enclosingStatementMatch(node),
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
        match: matchOf(node.getText()),
      });
    });
    return findings;
  },
};
