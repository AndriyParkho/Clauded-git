/**
 * Lettre d'une touche selon la disposition du clavier. Avec ⌥ sur Mac, `key` donne un caractère
 * spécial (∑, æ…) et `code` la position physique, celle d'un clavier QWERTY : en AZERTY, la touche
 * W a le code `KeyZ` et la touche A le code `KeyQ`. La table de la disposition active
 * (`navigator.keyboard.getLayoutMap`, Chrome et Electron) donne la vraie lettre ; ailleurs, `key`
 * quand c'est une lettre, sinon la position.
 */

interface KeyboardLayoutApi {
    getLayoutMap?: () => Promise<Iterable<[string, string]>>;
}

let layout: Map<string, string> | undefined;

/** Relit la disposition active (au démarrage et au retour sur la fenêtre : elle a pu changer). */
export function loadKeyboardLayout(): void {
    const keyboard = (navigator as Navigator & { keyboard?: KeyboardLayoutApi }).keyboard;
    keyboard
        ?.getLayoutMap?.()
        .then((map) => {
            layout = new Map(map);
        })
        .catch(() => undefined);
}

export function keyLetter(e: Pick<KeyboardEvent, 'code' | 'key'>): string | undefined {
    const mapped = layout?.get(e.code);
    if (mapped && /^\p{L}$/u.test(mapped)) return mapped.toLowerCase();
    if (/^[a-z]$/i.test(e.key)) return e.key.toLowerCase();
    return /^Key([A-Z])$/.exec(e.code)?.[1]?.toLowerCase();
}
