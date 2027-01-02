import { Component, type ReactNode } from "react";
import { EmptyState } from "./Feedback";

/** Keeps a page that crashes from taking the rest of the dashboard with it. `resetKey` (the address) clears it. */
export class ErrorBoundary extends Component<{ resetKey: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(previous: { resetKey: string }) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="card" role="alert">
        <EmptyState title="This page stopped working" actions={<button className="btn" onClick={() => window.location.reload()}>Reload</button>}>
          Nothing was lost on the server. Reload to try again. If it keeps happening, the browser console says what went wrong.
        </EmptyState>
      </div>
    );
  }
}
