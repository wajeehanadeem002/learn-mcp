import type { CallToolResult } from "@modelcontextprotocol/client";
import type { App, McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";

/**
 * What every widget needs from the host, through the standard MCP Apps API
 * only (@modelcontextprotocol/ext-apps), so the same page works in Claude,
 * ChatGPT and any other host that renders MCP Apps:
 *
 *   args    the arguments the model called the tool with (toolinput)
 *   result  the tool's result (toolresult): its structuredContent, or the
 *           error text when the tool returned isError
 *   app     the connection, for calling tools back through the host
 *
 * The listeners are added in onAppCreated, BEFORE the handshake: the host may
 * send the tool's input and result the moment the widget connects, and a
 * listener added later would miss them.
 */
export type Result<T> = { ok: true; data: T } | { ok: false; error: string };

export function useWidget<Args, Data>(name: string) {
  const [args, setArgs] = useState<Partial<Args> | null>(null);
  const [result, setResult] = useState<Result<Data> | null>(null);

  const { app, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    onAppCreated: (created) => {
      created.addEventListener("toolinput", (params) => setArgs((params.arguments ?? {}) as Partial<Args>));
      created.addEventListener("toolresult", (params) => setResult(readResult<Data>(params)));
      created.addEventListener("hostcontextchanged", applySafeArea);
    },
  });

  // The host's colours, fonts and light or dark theme, as CSS variables and
  // color-scheme on <html>, now and whenever the host changes them.
  useHostStyles(app, app?.getHostContext());
  useEffect(() => applySafeArea(app?.getHostContext()), [app]);

  return { app, connectError: error, args, result, setResult };
}

/**
 * Keeps content clear of anything the host draws over the widget, such as a
 * phone's notch or the chat's message box in fullscreen. The host says how
 * much in safeAreaInsets (pixels); hosts that don't send it leave no padding.
 */
function applySafeArea(context: Partial<McpUiHostContext> | undefined): void {
  const insets = context?.safeAreaInsets;
  if (!insets) return;
  document.body.style.padding = `${insets.top}px ${insets.right}px ${insets.bottom}px ${insets.left}px`;
}

/**
 * Calls one of this server's tools from inside the widget. The host sends it
 * to /mcp with the user's own token, so the server checks the company and the
 * role again, exactly as for a call the model makes. The widget never holds a
 * token or a company ID.
 */
export async function callTool<Data>(app: App, name: string, args: Record<string, unknown>): Promise<Result<Data>> {
  try {
    return readResult<Data>(await app.callServerTool({ name, arguments: args }));
  } catch {
    // Transport failures throw (the host refused, or the connection is gone).
    return { ok: false, error: `Couldn't reach the server to run ${name}. Try again, or ask in the chat instead.` };
  }
}

/** The data, or the tool's own error text, which is written to be read. */
export function readResult<Data>(result: CallToolResult): Result<Data> {
  const text = result.content?.find((c) => c.type === "text")?.text;
  if (result.isError) return { ok: false, error: text ?? "The tool reported an error." };
  if (result.structuredContent === undefined) {
    return { ok: false, error: text ?? "The tool returned no data for this screen." };
  }
  return { ok: true, data: result.structuredContent as Data };
}
