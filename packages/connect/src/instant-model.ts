/**
 * Recognize the reserved selector in persisted configuration even when the site
 * no longer advertises it. Model discovery must use the server capability instead.
 */
export function isInstantModelSelector(selector: string): boolean {
  const id = selector.trim().split(":", 1)[0]?.toLowerCase();
  return id === "cgs-instant" || id === "cgs-openai/cgs-instant";
}
