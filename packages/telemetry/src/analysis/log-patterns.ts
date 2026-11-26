/**
 * Log message templating: replace variable tokens with placeholders so that
 * thousands of similar lines collapse into a handful of patterns.
 *
 * The rules are intentionally simple regular expressions that are valid in both
 * JavaScript and RE2 (ClickHouse `replaceRegexpAll`), so every backend produces
 * identical templates. Order matters: more specific rules run first.
 */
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
  // Identifiers like ord_8f3k2, req-12345, cart:991
  { pattern: "\\b[a-zA-Z]+[_:-][0-9a-zA-Z]*[0-9][0-9a-zA-Z]*\\b", replacement: "<id>" },
  // Numbers, including decimals and units such as 5000ms
  { pattern: "\\b[0-9]+(\\.[0-9]+)?([a-zA-Z%]{1,3})?\\b", replacement: "<num>" },
];

const compiled = LOG_TEMPLATE_RULES.map((r) => ({
  re: new RegExp(r.pattern, "g"),
  replacement: r.replacement,
}));

export function logTemplate(body: string): string {
  let out = body;
  for (const rule of compiled) out = out.replace(rule.re, rule.replacement);
  return out.length > 300 ? `${out.slice(0, 300)}…` : out;
}
