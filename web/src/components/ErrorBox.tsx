import type { ReactElement } from 'react';
import { useCallback, useState } from 'react';
import type { NoticeAction } from '../store';

/** Erreur de chargement, avec « Réessayer » quand on sait relancer la lecture. */
export function ErrorBox({ error, onRetry, className = 'pad' }: { error: string; onRetry?: (() => void) | undefined; className?: string }): ReactElement {
    return (
        <div className={`error error-box ${className}`} role="alert">
            <span className="error-box-text">{error}</span>
            {onRetry && (
                <button className="small" onClick={onRetry}>
                    Retry
                </button>
            )}
        </div>
    );
}

/**
 * Compteur à mettre dans les dépendances d'un effet de chargement : `retry()` le relance.
 * Sert aussi au bouton « Réessayer » des toasts d'erreur (`retryAction`).
 */
export function useRetry(): [attempt: number, retry: () => void] {
    const [attempt, setAttempt] = useState(0);
    const retry = useCallback(() => setAttempt((n) => n + 1), []);
    return [attempt, retry];
}

/** Bouton « Réessayer » d'un toast d'erreur. */
export const retryAction = (run: () => void): NoticeAction => ({ label: 'Retry', run });
