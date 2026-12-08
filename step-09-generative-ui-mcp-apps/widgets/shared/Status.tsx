import type { ReactNode } from "react";

/**
 * The states every widget shows before or instead of its data. role="status"
 * and role="alert" make screen readers announce them.
 */
export function Waiting({ connectError, what }: { connectError: Error | null; what: string }): ReactNode {
  if (connectError) {
    return (
      <p role="alert" className="error">
        This screen couldn't connect to the chat. The answer above still has the {what} as text.
      </p>
    );
  }
  return (
    <p role="status" className="muted">
      Loading the {what}…
    </p>
  );
}

export function ErrorMessage({ text }: { text: string }): ReactNode {
  return (
    <p role="alert" className="error">
      {text}
    </p>
  );
}
