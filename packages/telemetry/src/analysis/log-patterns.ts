/**
 * Log message templating: replace variable tokens with placeholders so that
 * thousands of similar lines collapse into a handful of patterns.
 *
 * The rules are intentionally simple regular expressions that are valid in both
 * JavaScript and RE2 (ClickHouse `replaceRegexpAll`), so every backend produces
 * identical templates. Order matters: more specific rules run first. A
 * replacement refers to a group of its pattern the RE2 way, as `\1`.
 */

/**
 * The name of a key=value pair that holds an identifier: `key`, `id`, or a name that ends in one
 * of them after a separator (`order_id`, `request.id`, `x-request-id`) or as a capitalised word
 * part (`orderId`, `messageKey`). Words that merely end in the letters (`valid`, `monkey`) and
 * names that go on after them (`minimumIdle`) do not match.
 */
const ID_KEY = "(?:[A-Za-z0-9]+[_.-])*(?:id|Id|ID|key|Key|KEY)|[A-Za-z][A-Za-z0-9]*(?:Id|ID|Key)";

export const LOG_TEMPLATE_RULES: ReadonlyArray<{ pattern: string; replacement: string }> = [
  // UUIDs
  {
    pattern: "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}",
    replacement: "<uuid>",
  },
  // IPv4 addresses (optionally with port)
  { pattern: "\\b[0-9]{1,3}(\\.[0-9]{1,3}){3}(:[0-9]+)?\\b", replacement: "<ip>" },
  // Long hex identifiers (trace ids, hashes)
  { pattern: "\\b[0-9a-fA-F]{12,}\\b", replacement: "<hex>" },
  // Identifiers like ord_8f3k2, req-12345, cart:991. The digit keeps ordinary hyphenated words
  // (dead-letter, order-events) out.
  { pattern: "\\b[a-zA-Z]+[_:-][0-9a-zA-Z]*[0-9][0-9a-zA-Z]*\\b", replacement: "<id>" },
  // Numbers, including decimals and units such as 5000ms
  { pattern: "\\b[0-9]+(\\.[0-9]+)?([a-zA-Z%]{1,3})?\\b", replacement: "<num>" },
  // What is left of key=<identifier>: a random identifier holds no digit now and then
  // (key=ord_ktrfxzgqfh), so the rules above pass it by and every such line becomes a pattern
  // of its own. It runs last and only takes a whole value that no rule has touched, so
  // `id=<num>` and `key=<uuid>` stay as they are.
  {
    pattern: `\\b(${ID_KEY})=[^\\s,;)\\]}"'<]+(\\s|[,;)\\]}"']|$)`,
    replacement: "\\1=<id>\\2",
  },
];

const compiled = LOG_TEMPLATE_RULES.map((r) => ({
  re: new RegExp(r.pattern, "g"),
  // JavaScript writes a group reference as `$1` and a literal dollar sign as `$$`.
  replacement: r.replacement.replace(/\$/g, "$$$$").replace(/\\(\d)/g, "$$$1"),
}));

export function logTemplate(body: string): string {
  let out = body;
  for (const rule of compiled) out = out.replace(rule.re, rule.replacement);
  return out.length > 300 ? `${out.slice(0, 300)}…` : out;
}
