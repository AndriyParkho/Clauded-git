import type { SlashCommandInfo } from '../../shared/protocol';

/** Entrée de l'autocomplétion slash : une commande, ou l'un de ses usages tiré de son `argument-hint`. */
export interface SlashSuggestion {
    /** Clé unique et texte affiché (`core-review pr <n> --deep`). */
    label: string;
    /** Texte inséré dans le composer (`/core-review pr  --deep`), placeholders vidés. */
    insert: string;
    /** Position du curseur après insertion : au premier placeholder, sinon en fin de texte. */
    caret: number;
    /** Arguments restants à montrer (hint de la commande seule, rien pour un usage). */
    hint: string;
    description: string;
    /** Nom de la commande, pour le filtrage. */
    command: string;
}

/** Découpe sur les `|` de premier niveau (hors crochets et chevrons). */
function splitTop(text: string, separator: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let current = '';
    for (const char of text) {
        if (char === '[' || char === '<' || char === '(') depth++;
        if (char === ']' || char === '>' || char === ')') depth = Math.max(0, depth - 1);
        if (char === separator && depth === 0) {
            parts.push(current.trim());
            current = '';
        } else current += char;
    }
    parts.push(current.trim());
    return parts.filter(Boolean);
}

/**
 * Description d'un usage dans la description du skill, quand elle l'explique sous la forme
 * `` `self` (un agent relit…) ``.
 */
function usageDescription(description: string, usage: string): string | undefined {
    const escaped = usage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`\`${escaped}\`\\s*\\(([^)]*)\\)`).exec(description);
    return match?.[1]?.trim();
}

/** Insertion d'un usage : `pr <n> --deep` → `/core-review pr  --deep`, curseur à la place de `<n>`. */
function insertion(name: string, usage: string): { insert: string; caret: number } {
    const prefix = `/${name} `;
    const at = usage.search(/<[^>]*>/);
    if (at < 0) return { insert: `${prefix}${usage} `, caret: prefix.length + usage.length + 1 };
    const cleaned = usage.replace(/<[^>]*>/g, '').replace(/\s+$/, '');
    return { insert: `${prefix}${cleaned}${cleaned.length > at ? '' : ' '}`, caret: prefix.length + at };
}

/**
 * La commande, puis un usage par alternative de son `argument-hint` (`self | pr <n> [--deep] [--post]`) :
 * `self`, `pr <n>`, et une variante par option entre crochets commençant par `-` (`pr <n> --deep`).
 * Un hint sans alternative ni option ne donne que la commande.
 */
export function slashSuggestions(command: SlashCommandInfo): SlashSuggestion[] {
    const base: SlashSuggestion = {
        label: command.name,
        insert: `/${command.name} `,
        caret: command.name.length + 2,
        hint: command.argumentHint,
        description: command.description,
        command: command.name,
    };
    const hint = command.argumentHint.trim();
    if (!hint) return [base];

    const usages: Array<{ usage: string; description: string }> = [];
    const flagsOf = (text: string): string[] => [...text.matchAll(/\[\s*(-[^\]]*?)\s*\]/g)].map((m) => m[1] ?? '');
    const withoutFlags = hint.replace(/\[\s*-[^\]]*\]/g, '').replace(/\s+/g, ' ').trim();

    // Modes facultatifs suivis d'options communes : `[self | pr <n>] [--deep] [--post]` →
    // `self`, `pr <n>`, puis `--deep` et `--post` seuls (la commande sans mode reste la première entrée).
    const optionalModes = /^\[(.*)\]$/.exec(withoutFlags)?.[1];
    if (optionalModes !== undefined && splitTop(optionalModes, '|').length > 1) {
        for (const mode of splitTop(optionalModes, '|')) {
            usages.push({ usage: mode, description: usageDescription(command.description, mode) ?? usageDescription(command.description, mode.split(' ')[0] ?? mode) ?? '' });
        }
        for (const flag of flagsOf(hint)) usages.push({ usage: flag, description: usageDescription(command.description, flag) ?? 'option' });
        return [base, ...usages.map(({ usage, description }) => ({ label: `${command.name} ${usage}`, ...insertion(command.name, usage), hint: '', description, command: command.name }))];
    }

    const alternatives = splitTop(hint, '|');
    for (const alternative of alternatives) {
        const flags = [...alternative.matchAll(/\[\s*(-[^\]]*?)\s*\]/g)].map((m) => m[1] ?? '');
        const core = alternative.replace(/\[\s*-[^\]]*\]/g, '').replace(/\s+/g, ' ').trim();
        if (!core && flags.length === 0) continue;
        if (core && alternatives.length > 1) {
            usages.push({ usage: core, description: usageDescription(command.description, core) ?? usageDescription(command.description, core.split(' ')[0] ?? core) ?? '' });
        }
        for (const flag of flags) {
            const usage = core ? `${core} ${flag}` : flag;
            usages.push({ usage, description: usageDescription(command.description, flag) ?? (core ? `option of ${core}` : 'option') });
        }
    }
    if (usages.length === 0) return [base];

    return [
        base,
        ...usages.map(({ usage, description }) => ({
            label: `${command.name} ${usage}`,
            ...insertion(command.name, usage),
            hint: '',
            description,
            command: command.name,
        })),
    ];
}
