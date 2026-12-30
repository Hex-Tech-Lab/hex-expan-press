/**
 * Rules mined from the reviews of PR #306 (30 December 2026).
 * Lessons: docs/lessons/PROJECT_LESSONS_HEX_EXPAN.md P56 and P57.
 *
 * Each rule was run on the version that had the mistake, and fires there. Precision comes first, so every rule lists what it misses.
 */
import { Node, SyntaxKind } from "ts-morph";
import type { CallExpression, ObjectLiteralExpression, SourceFile } from "ts-morph";
import type { Finding } from "../domain/Finding";
import type { Rule, RuleContext } from "../domain/Rule";
import { matchOf } from "../domain/match";
import { normalizePosixPath } from "../infra/PosixPath";

type Text = Pick<Finding, "severity" | "title" | "why" | "fix">;

const isTestFile = (path: string): boolean => /(^|\/)(__tests__|tests?|e2e)\/|\.(test|spec)\.tsx?$/.test(path);
const finding = (ctx: RuleContext, node: Node, text: Text): Finding => ({
  file: normalizePosixPath(ctx.filePath),
  ...text,
  match: matchOf(node.getFirstAncestor((a) => Node.isStatement(a)) ?? node),
});
const functionAround = (node: Node): Node =>
  node.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a) || Node.isFunctionExpression(a)) ?? node.getSourceFile();

/** The assertion made on `expect(…)`: its name, its argument, and whether `.not` turns it around. */
const assertionOf = (expectCall: Node): { name: string; argument: string; negated: boolean } | undefined => {
  let at: Node | undefined = expectCall.getParent();
  let negated = false;
  while (Node.isPropertyAccessExpression(at)) {
    const name = at.getName();
    const call: Node | undefined = at.getParent();
    if (Node.isCallExpression(call) && call.getExpression() === at) return { name, argument: call.getArguments()[0]?.getText() ?? "", negated };
    if (name === "not") negated = !negated;
    at = call;
  }
  return undefined;
};
const isExpect = (node: Node): node is CallExpression => Node.isCallExpression(node) && node.getExpression().getText() === "expect";

/** The list below `.every(`, without steps that keep its length: `Object.values(x).map(f)` is about x, `spy.mock.calls` about spy. */
const listOf = (node: Node): Node => {
  if (Node.isParenthesizedExpression(node) || Node.isNonNullExpression(node) || Node.isAsExpression(node)) return listOf(node.getExpression());
  if (Node.isCallExpression(node)) {
    const callee = node.getExpression();
    if (/^Object\.(values|keys|entries)$/.test(callee.getText()) && node.getArguments().length > 0) return listOf(node.getArguments()[0]);
    if (Node.isPropertyAccessExpression(callee) && callee.getName() === "map") return listOf(callee.getExpression());
  }
  if (Node.isPropertyAccessExpression(node) && node.getName() === "calls") {
    const mock = node.getExpression();
    if (Node.isPropertyAccessExpression(mock) && mock.getName() === "mock") return listOf(mock.getExpression());
  }
  return node;
};
/** A list written out with at least one element, or a constant that holds one. */
const isWrittenOut = (node: Node): boolean => {
  if (Node.isArrayLiteralExpression(node)) return node.getElements().some((e) => !Node.isSpreadElement(e));
  if (!Node.isIdentifier(node)) return false;
  const declared = node.getSymbol()?.getDeclarations()[0];
  if (!Node.isVariableDeclaration(declared) || !/^const\b/.test(declared.getVariableStatement()?.getText().replace(/^export\s+/, "") ?? "")) return false;
  const value = declared.getInitializer();
  return Node.isArrayLiteralExpression(value) && isWrittenOut(value);
};

/** Whether this runs whenever the other one is reached: no `if`, loop or `?:` around it that is not around the other one too. */
const runsWith = (node: Node, other: Node): boolean => {
  const around = new Set(other.getAncestors());
  return node.getAncestors().every((a) => around.has(a) || !(Node.isIfStatement(a) || Node.isIterationStatement(a) || Node.isConditionalExpression(a) || Node.isCatchClause(a) || Node.isSwitchStatement(a)));
};

/** Whether this `expect(…)` can only pass when the list has an entry. */
const provesEntries = (expectCall: CallExpression, list: string): boolean => {
  const subject = expectCall.getArguments()[0];
  const made = assertionOf(expectCall);
  if (subject === undefined || made === undefined) return false;
  // `const sent = calls.map(f); expect(sent).toEqual([…])` is about the calls too.
  const declared = Node.isIdentifier(subject) ? subject.getSymbol()?.getDeclarations()[0] : undefined;
  const value = Node.isVariableDeclaration(declared) ? declared.getInitializer() : undefined;
  const about = [subject, value].some((part) => part !== undefined && listOf(part).getText() === list);
  // A count that is not a number in the text, such as `rows.length`, is trusted: NaN is not zero.
  const count = Number(made.argument);
  if (about && /^(toHaveLength|toHaveBeenCalledTimes)$/.test(made.name)) return made.negated === (count === 0);
  if (about && /^(toHaveBeenCalled|toHaveBeenCalledOnce|toHaveBeenCalledWith|toHaveBeenCalledExactlyOnceWith|toHaveBeenLastCalledWith|toHaveBeenNthCalledWith)$/.test(made.name)) return !made.negated;
  if (about && /^(toContain|toContainEqual)$/.test(made.name)) return !made.negated;
  if (about && /^(toEqual|toStrictEqual)$/.test(made.name)) {
    const value = expectCall.getFirstAncestor((a) => Node.isCallExpression(a) && a !== expectCall);
    const compared = Node.isCallExpression(value) ? value.getArguments()[0] : undefined;
    return !made.negated && compared !== undefined && isWrittenOut(compared);
  }
  if (Node.isPropertyAccessExpression(subject) && subject.getName() === "length" && listOf(subject.getExpression()).getText() === list) {
    if (/^(toBeGreaterThan|toBeGreaterThanOrEqual)$/.test(made.name)) return !made.negated && (made.name === "toBeGreaterThan" ? count >= 0 : count >= 1);
    return /^(toBe|toEqual)$/.test(made.name) && made.negated === (count === 0);
  }
  // `some(…)` is only true when there is an entry.
  if (Node.isCallExpression(subject)) {
    const callee = subject.getExpression();
    return Node.isPropertyAccessExpression(callee) && callee.getName() === "some" && listOf(callee.getExpression()).getText() === list && made.argument === "true" && !made.negated;
  }
  return false;
};

/**
 * PR #306: `expect(report.mock.calls.every(…)).toBe(true)` was meant to prove that a full store is reported. It also passes when
 * nothing was reported at all, because every() of an empty list is true.
 * Flags `expect(<list>.every(…))` that must be true, in a test that never proves the list has an entry: by its length, its calls, a
 * `some(…)`, or a list written out in the file.
 * Gaps: a list that is filled on the way there, and a proof made in a helper, are not read: say the length in the test. A written-out list
 * that is emptied later, and a `for` loop of assertions over an empty list, have the same fault and are not seen.
 */
export const EveryOnPossiblyEmptyListRule: Rule = {
  name: "lessons-20261230-every-on-possibly-empty-list",
  scope: "file",
  check: (ctx) => {
    if (!isTestFile(ctx.filePath)) return [];
    const findings: Finding[] = [];
    const expects = (ctx.ast as SourceFile).getDescendantsOfKind(SyntaxKind.CallExpression).filter(isExpect);
    for (const call of expects) {
      const subject = call.getArguments()[0];
      if (!Node.isCallExpression(subject)) continue;
      const callee = subject.getExpression();
      if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== "every") continue;
      const made = assertionOf(call);
      const mustBeTrue = made !== undefined && (made.negated ? made.argument === "false" || made.name === "toBeFalsy" : made.argument === "true" || made.name === "toBeTruthy");
      if (!mustBeTrue) continue;
      const list = listOf(callee.getExpression());
      if (isWrittenOut(list)) continue;
      const test = functionAround(call);
      if (expects.some((other) => other !== call && functionAround(other) === test && runsWith(other, call) && provesEntries(other, list.getText()))) continue;
      findings.push(finding(ctx, call, {
        severity: "high",
        title: `A test that also passes when the list is empty: ${list.getText().replace(/\s+/g, " ").slice(0, 60)}`,
        why: "every() of an empty list is true, so the test stays green when the thing it should prove never happened (PR #306).",
        fix: "Say the length first: expect(list).toHaveLength(n), or toHaveBeenCalledTimes(n) for a spy.",
      }));
    }
    return findings;
  },
};

/** A key whose name comes from a setting: `[GLOBAL.delivery.buyer_consent_metadata_key]`, `[o.order_ref_key]`. */
const SETTING_KEY = /^\w[\w.]*\.\w+_key$/;

/** The keys an object literal can hold, also through `...(x ? { key: 1 } : {})`. A spread of another value counts as unknown keys. */
const keysOf = (object: ObjectLiteralExpression): string[] =>
  object.getProperties().flatMap((property) => {
    if (Node.isSpreadAssignment(property)) {
      let value: Node = property.getExpression();
      while (Node.isParenthesizedExpression(value)) value = value.getExpression();
      // `on && {…}` gives the right side or nothing; `a || {…}` and `a ?? {…}` can give either.
      const parts = Node.isConditionalExpression(value) ? [value.getWhenTrue(), value.getWhenFalse()]
        : !Node.isBinaryExpression(value) ? [value]
        : value.getOperatorToken().getKind() === SyntaxKind.AmpersandAmpersandToken ? [value.getRight()] : [value.getLeft(), value.getRight()];
      return parts.flatMap((part) => (Node.isObjectLiteralExpression(part) ? keysOf(part) : [`...${part.getText()}`]));
    }
    const name = property.getNameNode();
    return [Node.isComputedPropertyName(name) ? name.getExpression().getText() : name.getText()];
  });

/**
 * PR #306: the name under which the buyer's consent goes to Whop is a setting. It shared one object with `reference_id` and
 * `product_id`, so a setting with one of those names would have replaced the consent without an error. Paddle's two names had the same fault.
 * Flags an object literal with a key read from a setting (`[….…_key]`) next to any other key, in the literal or set on that variable later.
 * Gaps: a setting copied to a constant first, a setting whose name does not end in `_key`, and `Object.assign` are not seen. The check
 * that keeps the names apart belongs where the setting is read, which this rule cannot see: record it in the baseline with its place.
 */
export const SettingKeyCanOverwriteRule: Rule = {
  name: "lessons-20261230-setting-key-can-overwrite",
  scope: "file",
  check: (ctx) => {
    if (isTestFile(ctx.filePath)) return [];
    const findings: Finding[] = [];
    for (const object of (ctx.ast as SourceFile).getDescendantsOfKind(SyntaxKind.ObjectLiteralExpression)) {
      // A literal inside a spread belongs to the object around it, which is judged as a whole.
      if (Node.isSpreadAssignment(object.getAncestors().find((a) => !Node.isParenthesizedExpression(a) && !Node.isConditionalExpression(a) && !Node.isBinaryExpression(a)))) continue;
      const own = keysOf(object);
      const fromSetting = own.find((key) => SETTING_KEY.test(key));
      if (fromSetting === undefined) continue;
      const keys = new Set(own);
      const holder = object.getParent();
      // `const data = {…}`, or `data = {…}` after `let data`.
      const variable = Node.isVariableDeclaration(holder) ? holder.getNameNode()
        : Node.isBinaryExpression(holder) && holder.getOperatorToken().getKind() === SyntaxKind.EqualsToken && holder.getRight() === object ? holder.getLeft() : undefined;
      if (Node.isIdentifier(variable)) {
        const isSame = (node: Node): boolean => Node.isIdentifier(node) && node.getSymbol() === variable.getSymbol();
        for (const set of functionAround(object).getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
          const target = set.getLeft();
          if (set.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
          if (Node.isElementAccessExpression(target) && isSame(target.getExpression())) keys.add(target.getArgumentExpression()?.getText() ?? "?");
          if (Node.isPropertyAccessExpression(target) && isSame(target.getExpression())) keys.add(target.getName());
        }
      }
      if (keys.size < 2) continue;
      findings.push(finding(ctx, object, {
        severity: "high",
        title: `A setting names a key that can overwrite another one: ${fromSetting}`,
        why: "When the setting has the name of another key in the same object, one value replaces the other without an error. A buyer's consent was one of them (PR #306).",
        fix: "Refuse such a name where the setting is read, test that, and record the place in the baseline.",
      }));
    }
    return findings;
  },
};
