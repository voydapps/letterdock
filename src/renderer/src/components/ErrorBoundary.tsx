// Stops a render error from blanking a window. Each window wraps its root in one.
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { logRenderer } from '../lib/api';
import { Button } from './ui';

interface Props {
  children: ReactNode;
  /** Replaces the default "Something went wrong" screen. */
  fallback?: () => ReactNode;
}

export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  override state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override componentDidCatch(error: Error, info: ErrorInfo) {
    logRenderer('error', `${error.message}\n${info.componentStack ?? ''}`);
  }
  override render() {
    if (!this.state.error) return this.props.children;
    if (this.props.fallback) return this.props.fallback();
    return (
      <div className="err-boundary" role="alert">
        <h2 style={{ marginBottom: 12 }}>Something went wrong</h2>
        <p style={{ marginBottom: 16 }}>The screen could not be shown. Your mail is safe.</p>
        <Button variant="primary" onClick={() => this.setState({ error: null })}>
          Try again
        </Button>
      </div>
    );
  }
}
