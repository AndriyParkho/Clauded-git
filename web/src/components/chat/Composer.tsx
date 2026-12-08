import type { ReactElement } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { imageFiles, toAttachment } from '../../images';
import { EMPTY_INPUT, useStore } from '../../store';
import type { ImageAttachment, SlashCommandInfo } from '../../../../shared/protocol';
import { slashSuggestions, type SlashSuggestion } from '../../slashUsages';

interface Props {
    /** Onglet du chat : la saisie en cours lui appartient et survit au changement d'onglet. */
    runId: number;
    commands: SlashCommandInfo[];
    running: boolean;
    /** Texte à placer dans la saisie (une fois), par exemple le contexte d'une issue. */
    draft?: string | undefined;
    onDraftConsumed?: () => void;
    /** Des passages cités attendent : on peut envoyer sans rien taper. */
    hasQuotes?: boolean;
    onSend: (text: string, images: ImageAttachment[]) => void;
    onStop: () => void;
}

export function Composer({ runId, commands, running, draft, onDraftConsumed, hasQuotes, onSend, onStop }: Props): ReactElement {
    const { text, images } = useStore((s) => s.inputs[runId] ?? EMPTY_INPUT);
    const setInput = useStore((s) => s.setInput);
    const setText = (next: string): void => setInput(runId, () => ({ text: next }));
    const setImages = (next: ImageAttachment[] | ((current: ImageAttachment[]) => ImageAttachment[])): void =>
        setInput(runId, (input) => ({ images: typeof next === 'function' ? next(input.images) : next }));
    const [dragging, setDragging] = useState(false);
    const [cursor, setCursor] = useState(0);
    const area = useRef<HTMLTextAreaElement>(null);
    const picker = useRef<HTMLInputElement>(null);
    const notify = useStore((s) => s.notify);

    useEffect(() => {
        if (draft === undefined) return;
        setText(draft);
        onDraftConsumed?.();
        const el = area.current;
        if (el) {
            el.focus();
            // Le curseur va à la fin de la première ligne : c'est là qu'on écrit sa question.
            const end = draft.indexOf('\n');
            el.setSelectionRange(end < 0 ? draft.length : end, end < 0 ? draft.length : end);
        }
    }, [draft, onDraftConsumed]);

    // Autocomplétion des commandes slash tant que la première ligne n'a pas d'espace.
    const query = text.startsWith('/') && !/\s/.test(text) ? text.slice(1).toLowerCase() : undefined;
    // Chaque commande, suivie de ses usages (`/core-review self`, `/core-review pr <n>`…).
    const entries = useMemo(() => commands.flatMap(slashSuggestions), [commands]);
    const suggestions = useMemo(() => (query === undefined ? [] : entries.filter((c) => c.command.toLowerCase().includes(query)).slice(0, 12)), [entries, query]);

    useEffect(() => setCursor(0), [query]);

    useEffect(() => {
        const el = area.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
    }, [text]);

    /** Ajoute des fichiers image (collés, glissés ou choisis) aux pièces jointes du prochain message. */
    const attach = async (files: File[]): Promise<void> => {
        for (const file of files) {
            try {
                const attachment = await toAttachment(file);
                setImages((current) => [...current, attachment]);
            } catch (error) {
                notify(`Image skipped: ${String(error instanceof Error ? error.message : error)}`);
            }
        }
        area.current?.focus();
    };

    const onPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>): void => {
        const files = imageFiles(event.clipboardData);
        if (files.length === 0) return;
        event.preventDefault();
        void attach(files);
    };

    const onDrop = (event: React.DragEvent<HTMLDivElement>): void => {
        event.preventDefault();
        setDragging(false);
        void attach(imageFiles(event.dataTransfer));
    };

    const accept = (suggestion: SlashSuggestion): void => {
        setText(suggestion.insert);
        // Curseur au premier argument à remplir (`<n>`) une fois le texte rendu.
        requestAnimationFrame(() => {
            const el = area.current;
            if (!el) return;
            el.focus();
            el.setSelectionRange(suggestion.caret, suggestion.caret);
        });
    };

    const submit = (): void => {
        const value = text.trim();
        if (!value && images.length === 0 && !hasQuotes) return;
        onSend(value, images);
        setText('');
        setImages([]);
    };

    const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
        if (suggestions.length > 0) {
            if (event.key === 'ArrowDown') {
                event.preventDefault();
                setCursor((cursor + 1) % suggestions.length);
                return;
            }
            if (event.key === 'ArrowUp') {
                event.preventDefault();
                setCursor((cursor - 1 + suggestions.length) % suggestions.length);
                return;
            }
            if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && text !== `/${suggestions[cursor]?.label}`)) {
                event.preventDefault();
                const chosen = suggestions[cursor];
                if (chosen) accept(chosen);
                return;
            }
        }
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            submit();
        }
    };

    const canSend = Boolean(text.trim()) || images.length > 0 || Boolean(hasQuotes);

    return (
        <div
            className={`composer ${dragging ? 'dragging' : ''}`}
            onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
        >
            {suggestions.length > 0 && (
                <div className="suggestions">
                    {suggestions.map((suggestion, i) => (
                        <button key={suggestion.label} className={i === cursor ? 'selected' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => accept(suggestion)}>
                            <span className="mono">/{suggestion.label}</span>
                            <span className="muted">
                                {suggestion.hint ? `${suggestion.hint}${suggestion.description ? ' · ' : ''}` : ''}
                                {suggestion.description}
                            </span>
                        </button>
                    ))}
                </div>
            )}
            {images.length > 0 && (
                <div className="attachments">
                    {images.map((image, i) => (
                        <span key={i} className="attachment" title={image.name ?? `image ${i + 1}`}>
                            <img src={`data:${image.mediaType};base64,${image.data}`} alt="" />
                            <button className="attachment-remove" onClick={() => setImages(images.filter((_, j) => j !== i))} title="Remove">
                                ×
                            </button>
                        </span>
                    ))}
                </div>
            )}
            <div className="composer-row">
                <button className="attach" onClick={() => picker.current?.click()} title="Attach an image (or paste / drop it into the input)">
                    📎
                </button>
                <input
                    ref={picker}
                    type="file"
                    accept="image/*"
                    multiple
                    hidden
                    onChange={(e) => {
                        void attach(Array.from(e.target.files ?? []));
                        e.target.value = '';
                    }}
                />
                <textarea
                    ref={area}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    onKeyDown={onKeyDown}
                    onPaste={onPaste}
                    placeholder="Message Claude… (Enter to send, Shift+Enter for a new line, / for commands, ⌘V to paste an image, ⌥↵ or ⌥Space to approve a request)"
                    rows={2}
                />
                {running ? (
                    <button className="danger" onClick={onStop} title="Interrupt Claude">
                        Stop
                    </button>
                ) : (
                    <button className="primary" onClick={submit} disabled={!canSend}>
                        Send
                    </button>
                )}
            </div>
        </div>
    );
}
