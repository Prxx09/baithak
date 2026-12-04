import { Component, type ErrorInfo, type ReactNode } from 'react';

/** Keep an unexpected render or stale deployment chunk from leaving a blank page. */
export class AppBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Avoid logging room content or invitation URLs. An operator can add a
    // redacted error reporter here without changing the recovery experience.
  }
  render() {
    if (this.state.failed) return <main className="wrap room-ended" role="alert">
      <span className="eyebrow">LET’S GET YOU BACK</span>
      <h1>The room couldn’t load.</h1>
      <p>Reload to try again. If you were in a room, your invitation will stay in the address bar.</p>
      <button className="button primary" onClick={() => location.reload()}>Reload Baithak</button>
      <a className="button secondary" href="/">Back to home</a>
    </main>;
    return this.props.children;
  }
}
