export function extractJsonObjectText(text: string): string {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) {
    throw new Error('No JSON object found in text.');
  }
  return text.slice(start, end + 1);
}

export function parseJsonFromText<T>(text: string): T {
  return JSON.parse(extractJsonObjectText(text)) as T;
}

export function normalizeSnippetValue(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return value;
  return value.replace(/\s*[（(]snippet:.*[)）]\s*$/is, '').trim();
}
