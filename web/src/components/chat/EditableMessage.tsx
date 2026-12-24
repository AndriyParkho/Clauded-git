import type { ReactElement, ReactNode } from 'react';
import { useLayoutEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { Icon } from '../Icon';
import { sideEffects, type Item } from './items';
import type { ImageAttachment } from '../../../../shared/protocol';

interface Props {
    runId: number;
    uuid: string;
    text: string;
    images: ImageAttachment[] | undefined;
    /** Claude travaille : il faut l'interrompre avant de modifier. */
    busy: boolean;
    /** Ce qui suit le message, lu à l'ouverture de la saisie (pour dire ce qui ne sera pas annulé). */
    following: () => Item[];
    children: ReactNode;
}

const plural = (n: number, word: string): string => `${n} ${word}${n > 1 ? 's' : ''}`;

/** Message envoyé, avec un crayon au survol : le modifier relance la conversation à partir de lui. */
export function EditableMessage({ runId, uuid, text, images, busy, following, children }: Props): ReactElement {
    const [effects, setEffects] = useState<ReturnType<typeof sideEffects> | undefined>();
    if (effects) return <Editor runId={runId} uuid={uuid} text={text} images={images} busy={busy} effects={effects} onClose={() => setEffects(undefined)} />;
    return (
        <div className="user-line">
            <button
                className="small user-edit"
                disabled={busy}
                onClick={() => setEffects(sideEffects(following()))}
                title={busy ? 'Interrupt Claude before editing a message' : 'Edit this message and restart the conversation from here'}
                aria-label="Edit message"
            >
                <Icon name="pencil" size={13} />
            </button>
            {children}
        </div>
    );
}

function Editor({ runId, uuid, text, images, busy, effects, onClose }: Omit<Props, 'following' | 'children'> & { effects: ReturnType<typeof sideEffects>; onClose: () => void }): ReactElement {
    const [value, setValue] = useState(text);
    const [sending, setSending] = useState(false);
    const [error, setError] = useState<string | undefined>();
    const area = useRef<HTMLTextAreaElement>(null);
    const canSend = !busy && !sending && (value.trim() !== '' || Boolean(images?.length));

    useLayoutEffect(() => {
        const el = area.current;
        el?.focus();
        el?.setSelectionRange(el.value.length, el.value.length);
    }, []);
    useLayoutEffect(() => {
        const el = area.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${Math.min(el.scrollHeight + 2, 400)}px`;
    }, [value]);

    const submit = async (): Promise<void> => {
        if (!canSend) return;
        setSending(true);
        setError(undefined);
        try {
            // Le serveur rediffuse l'onglet : ce message et la suite disparaissent, le nouveau arrive.
            await api.editMessage(runId, uuid, value.trim());
            onClose();
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
            setSending(false);
        }
    };

    const kept = [effects.files.length ? `${plural(effects.files.length, 'file')} changed` : '', effects.commands ? `${plural(effects.commands, 'command')} run` : ''].filter(Boolean).join(' and ');
    return (
        <div className="msg user user-editor">
            <textarea
                ref={area}
                value={value}
                disabled={sending}
                aria-label="Edit message"
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Escape') {
                        e.preventDefault();
                        onClose();
                    } else if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void submit();
                    }
                }}
            />
            {images && images.length > 0 && <div className="muted">{plural(images.length, 'attached image')} kept</div>}
            {kept && (
                <div className="user-edit-warning" title={effects.files.join('\n') || undefined}>
                    ⚠ Not undone: {kept} by Claude since this message. Claude will not remember doing it.
                </div>
            )}
            {error && <div className="error">{error}</div>}
            <div className="user-edit-actions">
                <span className="muted">Everything after this message leaves the chat.</span>
                <span className="spacer" />
                <button className="small" onClick={onClose} disabled={sending}>
                    Cancel
                </button>
                <button className="small primary" onClick={() => void submit()} disabled={!canSend} title={busy ? 'Interrupt Claude first' : 'Enter'}>
                    {sending ? 'Sending…' : 'Send'}
                </button>
            </div>
        </div>
    );
}
