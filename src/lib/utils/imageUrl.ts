/**
 * Normalize an image URL so a webview can load it.
 *
 * YouTube hands out protocol-relative URLs ("//host/path") for channel
 * avatars, which a webview treats as an invalid source.
 */
export function normalizeImageUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  return trimmed;
}
