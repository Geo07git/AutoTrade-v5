import React, { Component, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

class RootErrorBoundary extends Component<any, any> {
  state = { hasError: false, error: null as any, errorInfo: null as any };

  static getDerivedStateFromError(error: any) {
    return { hasError: true, error };
  }

  componentDidCatch(error: any, errorInfo: any) {
    console.error('[TB5 RootErrorBoundary caught error]', error, errorInfo);
    (this as any).setState({ errorInfo });
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-black text-amber-300 font-mono p-8 flex flex-col items-center justify-center">
          <div className="max-w-2xl bg-zinc-950 border border-rose-500/50 rounded-lg p-6 shadow-2xl space-y-4">
            <h1 className="text-lg font-bold text-rose-400">TradeBot Pro Terminal — Eroare de Randare UI</h1>
            <p className="text-xs text-zinc-300">
              A apărut o excepție necapturată în interfață sau la încărcarea modulelor. Detalii tehnice:
            </p>
            <div className="bg-black/80 border border-zinc-800 rounded p-3 text-xs text-rose-300 overflow-auto max-h-48">
              {this.state.error?.toString() || 'Eroare necunoscută'}
            </div>
            {this.state.errorInfo?.componentStack && (
              <pre className="text-[10px] text-zinc-500 overflow-auto max-h-32">
                {this.state.errorInfo.componentStack}
              </pre>
            )}
            <button
              onClick={() => window.location.reload()}
              className="px-4 py-2 bg-amber-500 hover:bg-amber-400 text-black font-bold rounded text-xs cursor-pointer"
            >
              Reîncarcă Aplicația (Hard Reload)
            </button>
          </div>
        </div>
      );
    }
    return (this as any).props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </StrictMode>,
);

