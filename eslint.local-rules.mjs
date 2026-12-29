/*
 * Rules a selector of `no-restricted-syntax` cannot write, because they compute a value or compare two parts of the code.
 * `src/architecture/lint-rules.test.ts` seeds each one.
 */

const DAY_MS = 86_400_000;

/** The factors of a chain of `*`. */
const factors = (node) => (node.type === "BinaryExpression" && node.operator === "*" ? [...factors(node.left), ...factors(node.right)] : [node]);

const dayMs = {
  meta: { type: "suggestion", schema: [], messages: { own: "A day in milliseconds is `DAY_MS` from @/shared/utc-day, whichever way the factors are written: `7 * DAY_MS`." } },
  create: (context) => ({
    "BinaryExpression[operator='*']"(node) {
      if (node.parent.type === "BinaryExpression" && node.parent.operator === "*") return;
      const numbers = factors(node).flatMap((factor) => (factor.type === "Literal" && typeof factor.value === "number" ? [factor.value] : []));
      const product = numbers.reduce((total, n) => total * n, 1);
      if (numbers.length > 1 && product >= DAY_MS && product % DAY_MS === 0) context.report({ node, messageId: "own" });
    },
  }),
};

const isOne = (node) => node.type === "Literal" && node.value === 1;
const textOf = (node) => {
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return node.type === "TemplateLiteral" && node.expressions.length === 0 ? node.quasis[0].value.cooked : null;
};
const many = (one) => [`${one}s`, `${one}es`, one.replace(/y$/, "ies")];

/** `n` in `n === 1 ? one : many` or `n !== 1 ? many : one`, with the two branches in that order. Null for any other choice. */
function choiceByNumber(node) {
  const { test } = node;
  if (test.type !== "BinaryExpression" || !/^[!=]==?$/.test(test.operator) || !(isOne(test.left) || isOne(test.right))) return null;
  const [one, other] = test.operator.startsWith("=") ? [node.consequent, node.alternate] : [node.alternate, node.consequent];
  return { count: isOne(test.right) ? test.left : test.right, one, other };
}

const countedNoun = {
  meta: {
    type: "suggestion",
    schema: [],
    messages: { own: "One module picks the noun for a number, @/shared/format-number. With the number: `countOf(n, \"lead\")`, `countOf(n, \"deal is\", \"deals are\")`. The noun alone: `nounFor(n, \"lead\")`." },
  },
  create(context) {
    const source = context.sourceCode;
    /** Whether `before` prints the number `count` itself, plain or formatted. */
    const prints = (before, count) => {
      const text = source.getText(before);
      return text === count || new RegExp(String.raw`^(?:formatCount|String|Number)\(`).test(text) && text.includes(count) || text.startsWith(`${count}.to`);
    };
    return {
      ConditionalExpression(node) {
        const choice = choiceByNumber(node);
        if (!choice) return;
        const [one, other] = [textOf(choice.one), textOf(choice.other)];
        const plural = one !== null && other !== null && (many(one).includes(other) || /^\s?s$/.test(other));
        const spelled = one !== null && /^1 /.test(one);
        let numbered = false;
        const { parent } = node;
        if (parent.type === "TemplateLiteral") {
          const at = parent.expressions.indexOf(node);
          numbered = at > 0 && /^\s+$/.test(parent.quasis[at].value.raw) && prints(parent.expressions[at - 1], source.getText(choice.count));
        }
        if (plural || spelled || numbered) context.report({ node, messageId: "own" });
      },
    };
  },
};

export const localRules = { rules: { "day-ms": dayMs, "counted-noun": countedNoun } };
