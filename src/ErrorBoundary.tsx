import { Component, type ErrorInfo, type ReactNode } from "react";
import { RotateCcw, TriangleAlert } from "lucide-react";

interface Props {
  children: ReactNode;
  /** What failed, e.g. "this connection". */
  scope?: string;
  /** Changing this resets the boundary (e.g. switching connection). */
  resetKey?: unknown;
  /** Called when the user clicks "Reload view", before the children mount again. */
  onReset?: () => void;
}

interface State {
  error?: Error;
  resetKey?: unknown;
}

/** Contains rendering crashes to one view instead of blanking the whole app. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = {};

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey !== state.resetKey ? { error: undefined, resetKey: props.resetKey } : null;
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Deliberately not logged: error text can contain query results.
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="crash">
        <TriangleAlert size={20} />
        <h3>Something went wrong in {this.props.scope ?? "this view"}</h3>
        <p className="muted">The rest of Vaaradhi is unaffected.</p>
        {/* Collapsed by default: the message can quote data from the view. */}
        <details className="crash-details">
          <summary>Details</summary>
          <code>{`${this.state.error.name}: ${this.state.error.message}`.slice(0, 500)}</code>
        </details>
        <button className="btn" onClick={() => {
            this.props.onReset?.();
            this.setState({ error: undefined });
          }}>
          <RotateCcw size={13} /> Reload view
        </button>
      </div>
    );
  }
}
