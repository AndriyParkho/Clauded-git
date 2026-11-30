import { query } from '@anthropic-ai/claude-agent-sdk';
import { ENGLISH_MODEL } from './config.js';
import type { EnglishFix, EnglishReview } from '../shared/protocol.js';

/**
 * English coach: before a message typed in the composer goes to the agent, a small model (Haiku)
 * checks it. Mistakes come back as a short list of substring fixes (cheap: the model never rewrites
 * the whole message, and code, paths or pasted logs stay byte-for-byte); a message written in another
 * language comes back translated. Only the last review of each tab is kept, in memory.
 */

const TIMEOUT_MS = 30_000;
/** Beyond this, the message is mostly pasted material: sent as written, without a review. */
const MAX_CHARS = 12_000;

const SYSTEM_PROMPT = `You are an English writing checker for a software developer who is not a native English speaker. They send messages to an AI coding agent and want to write them in correct English.

You receive one message. Answer with a single JSON object and nothing else:
{"language":"en"|"other","fixes":[{"from":"…","to":"…","why":"…"}],"translation":"…"}

Rules:
- Judge only the developer's own prose. Ignore and never change: code blocks, inline code, file paths, URLs, identifiers, command lines, stack traces and logs, and quoted or pasted material (lines starting with ">", content inside XML-like tags such as <pr-description> or <review_comments>).
- "language": "en" if the developer's own prose is English (even with mistakes or a few foreign technical words), "other" if it is mainly written in another language.
- If "en": list in "fixes" only real mistakes (spelling, grammar, wrong word, missing word, word order, unnatural phrasing that a native speaker would clearly change). Do not rewrite for style, do not change tone or meaning, keep the developer's technical vocabulary. "from" must be an exact substring of the message, as short as possible while being unique; "to" is its replacement; "why" is a short explanation (a few words). Omit "translation". If there is nothing to fix, "fixes" is [].
- If "other": put in "translation" the whole message translated into natural English, keeping its Markdown, line breaks, code, paths and quoted material exactly as they are. "fixes" is [].`;

/** Last review of each tab (only the latest message matters). */
const latest = new Map<number, EnglishReview>();

export function lastEnglishReview(runId: number): EnglishReview | undefined {
    return latest.get(runId);
}

/** The developer's own prose: without code, quoted lines (`> …`) and tagged pasted material. */
function ownProse(text: string): string {
    return text
        .replace(/```[\s\S]*?```/g, '')
        .replace(/<([a-z_-]+)>[\s\S]*?<\/\1>/gi, '')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('>'))
        .join('\n')
        .replace(/`[^`]*`/g, '');
}

/** Messages the coach leaves alone: slash commands, empty prose, very long prose. */
function skipReason(text: string): string | null {
    const trimmed = text.trim();
    if (trimmed.startsWith('/')) return 'slash command';
    const prose = ownProse(trimmed);
    if (!/[\p{L}]{2,}/u.test(prose)) return 'no prose to check';
    if (prose.length > MAX_CHARS) return 'message too long to check';
    // Long quoted passages are sent along (for context): beyond this, too costly to check.
    if (trimmed.length > MAX_CHARS * 4) return 'message too long to check';
    return null;
}

interface ModelAnswer {
    language?: unknown;
    fixes?: unknown;
    translation?: unknown;
}

function parseAnswer(raw: string): ModelAnswer {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('the checker did not answer with JSON');
    return JSON.parse(raw.slice(start, end + 1)) as ModelAnswer;
}

async function ask(text: string): Promise<ModelAnswer> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
        const q = query({
            prompt: `Message to check:\n<message>\n${text}\n</message>`,
            options: {
                model: ENGLISH_MODEL,
                tools: [],
                persistSession: false,
                settingSources: [],
                mcpServers: {},
                strictMcpConfig: true,
                maxTurns: 1,
                abortController: abort,
                systemPrompt: SYSTEM_PROMPT,
                env: { ...process.env, CLAUDECODE: undefined },
            },
        });
        for await (const message of q) {
            if (message.type !== 'result') continue;
            if (message.subtype !== 'success') throw new Error(`check interrupted (${message.subtype})`);
            return parseAnswer(message.result);
        }
        throw new Error('no answer from the checker');
    } finally {
        clearTimeout(timer);
    }
}

/** Is `at` inside a quoted line (`> …`, a passage of the agent's reply)? Those are never changed. */
function inQuote(text: string, at: number): boolean {
    const start = text.lastIndexOf('\n', at - 1) + 1;
    return text.slice(start, at + 1).trimStart().startsWith('>');
}

/** Applies the fixes whose `from` is found outside quoted lines, in order; the others are dropped. */
function applyFixes(text: string, fixes: EnglishFix[]): { text: string; applied: EnglishFix[] } {
    let out = text;
    const applied: EnglishFix[] = [];
    for (const fix of fixes) {
        if (!fix.from || fix.from === fix.to) continue;
        let at = out.indexOf(fix.from);
        while (at >= 0 && inQuote(out, at)) at = out.indexOf(fix.from, at + 1);
        if (at < 0) continue;
        out = out.slice(0, at) + fix.to + out.slice(at + fix.from.length);
        applied.push(fix);
    }
    return { text: out, applied };
}

function toFixes(value: unknown): EnglishFix[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((f: unknown) => {
        if (typeof f !== 'object' || f === null) return [];
        const { from, to, why } = f as Record<string, unknown>;
        return typeof from === 'string' && typeof to === 'string' ? [{ from, to, why: typeof why === 'string' ? why : '' }] : [];
    });
}

/**
 * Reviews a message before it is sent. Never throws: on failure the message goes out as written and
 * the review says why.
 */
export async function reviewEnglish(runId: number, text: string): Promise<EnglishReview> {
    const base = { runId, at: new Date().toISOString(), original: text };
    const skipped = skipReason(text);
    let review: EnglishReview;
    if (skipped) {
        review = { ...base, status: 'skipped', sent: text, fixes: [], note: skipped };
    } else {
        try {
            const answer = await ask(text);
            const translation = typeof answer.translation === 'string' ? answer.translation.trim() : '';
            if (answer.language === 'other' && translation) {
                review = { ...base, status: 'translated', sent: translation, fixes: [] };
            } else {
                const { text: sent, applied } = applyFixes(text, toFixes(answer.fixes));
                review = { ...base, status: applied.length ? 'corrected' : 'ok', sent, fixes: applied };
            }
        } catch (error) {
            review = { ...base, status: 'failed', sent: text, fixes: [], note: String(error instanceof Error ? error.message : error) };
        }
    }
    // Skipped messages (slash commands…) keep the previous review visible.
    if (review.status !== 'skipped') latest.set(runId, review);
    return review;
}
