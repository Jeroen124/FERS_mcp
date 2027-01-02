/** A `t` for where nobody chose a language: what an AI reads, the card in its chat, a report. */
export const inEnglish = (
  _key: string,
  text: string,
  values: Record<string, unknown> = {},
): string =>
  text.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
    String(values[name] ?? ""),
  );
