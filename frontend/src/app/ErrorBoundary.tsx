// A screen that fails to draw must not take the whole app with it. Without a boundary React removes
// everything on a render error — a blank window — and that includes the recorder, so a meeting being
// recorded dies too. Two of these wrap the app (see App.tsx): one around each screen, one around the
// shell; both sit INSIDE the recorder, which keeps recording whatever the screen does.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { desktop } from "../desktop/bridge";

/** To the console and, on desktop, the app's log file (userData/logs/sutra.log). */
export function reportError(kind: string, e: unknown, extra = ""): void {
  console.error(`[sutra] ${kind}`, e);
  try { desktop?.log?.(kind, `${(e as Error)?.stack ?? e}${extra ? `\n${extra}` : ""}`); } catch { /* best effort */ }
}

interface Props {
  children: ReactNode;
  /** "screen" = one page of the app; "app" = everything inside the recorder. */
  scope: "screen" | "app";
  /** When this changes (the address, for a screen), a shown error is cleared. */
  resetKey?: string;
}

export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) { return { error }; }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportError(`render:${this.props.scope}`, error, info.componentStack ?? "");
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="center" role="alert" style={this.props.scope === "app" ? { minHeight: "100vh" } : undefined}>
        <div>
          <div className="hero-mark"><TriangleAlert size={24} /></div>
          <p className="hero-title">This screen hit a problem</p>
          <p className="hero-text">Your meetings are safe, and a recording in progress keeps going.{error.message ? ` (${error.message.slice(0, 160)})` : ""}</p>
          <button className="btn" onClick={() => this.setState({ error: null })}>Try again</button>
        </div>
      </div>
    );
  }
}
