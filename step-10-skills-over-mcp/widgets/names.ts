/**
 * The widgets and the rules every built widget must meet. Shared by the build
 * script (scripts/build-widgets.ts) and its test, so both check the same thing.
 * Plain TypeScript with no browser or Worker code, so Node can run it as it is.
 */

/** One folder per widget under widgets/, each with an index.html. */
export const WIDGET_NAMES = ["orders-table", "sales-chart", "order-form"] as const;
export type WidgetName = (typeof WIDGET_NAMES)[number];

/**
 * The most one built widget may weigh, minified, before compression. A widget
 * is about 450 KB (about 130 KB gzipped): React and react-dom are about 190 KB,
 * and the standard ext-apps runtime brings the MCP client and Zod, which check
 * every message from the host. The host loads the page once per widget shown
 * in the chat, so a heavy page makes every answer slower: a new dependency
 * that pushes a widget past this limit fails the build.
 */
export const WIDGET_MAX_BYTES = 512 * 1024;

/**
 * Tags that would make the browser fetch a script, stylesheet or frame from
 * somewhere else. The host's sandbox blocks those, so the widget would render
 * blank. (URLs inside the code, such as React's error-page links, are only
 * text: they are never fetched, so they don't count.)
 */
export function externalReferences(html: string): string[] {
  const tags = html.match(/<(script|link|iframe|img)\b[^>]*\b(src|href)\s*=\s*["'][^"']+["'][^>]*>/gi) ?? [];
  return tags.filter((tag) => !/\b(src|href)\s*=\s*["']data:/i.test(tag));
}
