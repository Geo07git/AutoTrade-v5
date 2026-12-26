import React, { useEffect } from 'react';
import { AlertTriangle, CheckCircle2, Info, ShieldAlert } from 'lucide-react';

export type ConfirmActionTone = 'danger' | 'warning' | 'info';

export interface PendingConfirmAction {
  title: string;
  subtitle?: string;
  description: string;
  details?: string[];
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: ConfirmActionTone;
  onConfirm: () => void | Promise<void>;
}

interface ConfirmActionModalProps {
  action?: PendingConfirmAction | null;
  pending?: PendingConfirmAction | null;
  isBusy?: boolean;
  onClose: () => void;
}

export const ConfirmActionModal: React.FC<ConfirmActionModalProps> = ({
  action,
  pending,
  isBusy = false,
  onClose,
}) => {
  const currentAction = action ?? pending ?? null;

  useEffect(() => {
    if (!currentAction) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isBusy) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentAction, isBusy, onClose]);

  if (!currentAction) return null;

  const tone: ConfirmActionTone = currentAction.tone || 'warning';

  const borderToneClass =
    tone === 'danger'
      ? 'border-rose-500 shadow-[0_0_32px_rgba(244,63,94,0.38)]'
      : tone === 'warning'
      ? 'border-amber-500 shadow-[0_0_28px_rgba(245,158,11,0.3)]'
      : 'border-cyan-500 shadow-[0_0_28px_rgba(6,182,212,0.28)]';

  const iconBoxClass =
    tone === 'danger'
      ? 'bg-rose-950/80 border-rose-500/70 text-rose-400'
      : tone === 'warning'
      ? 'bg-amber-950/80 border-amber-500/70 text-amber-300'
      : 'bg-cyan-950/80 border-cyan-500/70 text-cyan-300';

  const titleClass =
    tone === 'danger'
      ? 'text-rose-400'
      : tone === 'warning'
      ? 'text-amber-300'
      : 'text-cyan-300';

  const bodyBoxClass =
    tone === 'danger'
      ? 'bg-rose-950/25 border-rose-500/40 text-zinc-200'
      : tone === 'warning'
      ? 'bg-amber-950/20 border-amber-500/35 text-zinc-200'
      : 'bg-cyan-950/20 border-cyan-500/35 text-zinc-200';

  const confirmBtnClass =
    tone === 'danger'
      ? 'bg-rose-600 hover:bg-rose-500 text-white border border-rose-400'
      : tone === 'warning'
      ? 'bg-amber-500 hover:bg-amber-400 text-black border border-amber-300'
      : 'bg-cyan-500 hover:bg-cyan-400 text-black border border-cyan-300';

  const Icon = tone === 'danger' ? ShieldAlert : tone === 'warning' ? AlertTriangle : Info;

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-[90] bg-black/85 backdrop-blur-xs flex items-end sm:items-center justify-center p-2.5 sm:p-4"
      onClick={() => {
        if (!isBusy) onClose();
      }}
    >
      <div
        className={`bg-zinc-950 border-2 rounded-lg p-4 sm:p-5 w-full max-w-md space-y-3.5 ${borderToneClass}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-2 border-b border-zinc-800 pb-3">
          <div className="flex items-start gap-2.5">
            <div className={`p-2 rounded border shrink-0 ${iconBoxClass}`}>
              <Icon className="w-5 h-5" />
            </div>
            <div>
              <h3 className={`font-black text-sm sm:text-base tracking-wide leading-tight ${titleClass}`}>
                {currentAction.title}
              </h3>
              <p className="text-[11px] text-zinc-400 mt-0.5">
                {currentAction.subtitle || 'Protecție anti-atingere accidentală (confirmare obligatorie)'}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            aria-label="Închide fereastra de confirmare"
            className="text-zinc-400 hover:text-white font-bold text-sm px-2.5 py-1.5 rounded hover:bg-zinc-900 cursor-pointer disabled:opacity-40"
          >
            ✕
          </button>
        </div>

        <div className={`border rounded p-3 space-y-2 text-xs leading-relaxed ${bodyBoxClass}`}>
          <p className="font-semibold text-white">{currentAction.description}</p>
          {currentAction.details && currentAction.details.length > 0 && (
            <ul className="list-disc list-inside space-y-1 text-[11px] text-zinc-300 font-mono">
              {currentAction.details.map((item, idx) => (
                <li key={idx}>{item}</li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            className="w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-4 py-2 bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-700 font-bold rounded text-xs cursor-pointer disabled:opacity-40"
          >
            {currentAction.cancelLabel || 'Anulează'}
          </button>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => {
              const run = currentAction.onConfirm;
              onClose();
              void run();
            }}
            className={`w-full sm:w-auto min-h-[44px] sm:min-h-[38px] px-4 py-2 font-black rounded text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40 ${confirmBtnClass}`}
          >
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{isBusy ? 'Se execută...' : currentAction.confirmLabel || 'Confirmă Acțiunea'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
