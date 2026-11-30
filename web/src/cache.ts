import { useCallback, useEffect, useReducer, useRef, useState } from 'react';

/**
 * Dernières réponses du serveur (PR, diff, issue, état de la branche), gardées pendant la vie de la
 * page. Un panneau démonté puis remonté (changement d'onglet) réaffiche aussitôt la dernière valeur,
 * puis la relit en arrière-plan : on ne repasse plus par « chargement… » à chaque retour.
 */
const entries = new Map<string, { data: unknown; at: number }>();
/** Au-delà, les entrées les plus anciennes partent (un diff peut peser lourd). */
const MAX_ENTRIES = 150;

function put(key: string, data: unknown): void {
    entries.delete(key);
    entries.set(key, { data, at: Date.now() });
    if (entries.size > MAX_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
    }
}

export interface Cached<T> {
    /** Dernière valeur connue pour la clé (peut-être en cours de relecture). */
    data: T | undefined;
    /** Erreur de la dernière lecture ; la valeur précédente reste affichable. */
    error: string | undefined;
    /** Relit maintenant, sans vider l'affichage. */
    reload: () => void;
}

/**
 * Lecture mise en cache par clé (`null` : rien à lire). Au montage, ou quand la clé change, la valeur
 * en cache sert tout de suite et une relecture part si elle a plus de `maxAgeMs` (0 par défaut : à
 * chaque montage ; le serveur garde de son côté les réponses de GitHub quelques secondes).
 */
export function useCached<T>(key: string | null, load: () => Promise<T>, maxAgeMs = 0): Cached<T> {
    const [, rerender] = useReducer((n: number) => n + 1, 0);
    const [error, setError] = useState<{ key: string; message: string } | undefined>();
    const loader = useRef(load);
    loader.current = load;

    const reload = useCallback(() => {
        if (key === null) return;
        loader
            .current()
            .then((data) => {
                put(key, data);
                setError((current) => (current?.key === key ? undefined : current));
                rerender();
            })
            .catch((e: unknown) => setError({ key, message: String(e) }));
    }, [key]);

    useEffect(() => {
        if (key === null) return;
        const hit = entries.get(key);
        if (!hit || Date.now() - hit.at >= maxAgeMs) reload();
    }, [key, reload, maxAgeMs]);

    return {
        data: key === null ? undefined : (entries.get(key)?.data as T | undefined),
        error: error?.key === key ? error.message : undefined,
        reload,
    };
}
