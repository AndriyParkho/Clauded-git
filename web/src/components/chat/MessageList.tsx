import type { ReactElement } from 'react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Markdown } from '../Markdown';
import { EditableMessage } from './EditableMessage';
import { buildItems, firstEditable, type Item } from './items';
import { ToolCard } from './ToolCard';
import type { RunView } from '../../store';
import type { ImageAttachment, Run } from '../../../../shared/protocol';

const USER_PREVIEW_CHARS = 280;
const USER_PREVIEW_LINES = 4;

/** Message utilisateur replié après envoi, comme dans Claude Code : un clic pour tout voir. */
/** Vignettes des images d'un message ; clic pour l'afficher en grand. */
export function ImageStrip({ images }: { images: ImageAttachment[] }): ReactElement {
    const [zoom, setZoom] = useState<number | null>(null);
    const src = (image: ImageAttachment): string => `data:${image.mediaType};base64,${image.data}`;
    return (
        <>
            <div className="user-images">
                {images.map((image, i) => (
                    <img
                        key={i}
                        src={src(image)}
                        alt={image.name ?? `image ${i + 1}`}
                        onClick={(e) => {
                            e.stopPropagation();
                            setZoom(i);
                        }}
                    />
                ))}
            </div>
            {zoom !== null && images[zoom] && (
                <div
                    className="lightbox"
                    onClick={(e) => {
                        e.stopPropagation();
                        setZoom(null);
                    }}
                >
                    <img src={src(images[zoom])} alt="" />
                </div>
            )}
        </>
    );
}

function UserBubble({ text, images }: { text: string; images?: ImageAttachment[] }): ReactElement {
    const [open, setOpen] = useState(false);
    const lines = text.split('\n');
    const long = text.length > USER_PREVIEW_CHARS || lines.length > USER_PREVIEW_LINES;
    const preview = long ? `${lines.slice(0, USER_PREVIEW_LINES).join('\n').slice(0, USER_PREVIEW_CHARS)}…` : text;
    return (
        <div className={`msg user ${long ? 'collapsible' : ''}`} onClick={() => long && setOpen(!open)} title={long ? (open ? 'Collapse' : 'Expand') : undefined}>
            {images && images.length > 0 && <ImageStrip images={images} />}
            {text && <pre className="user-text">{open ? text : preview}</pre>}
            {long && <span className="user-toggle">{open ? 'collapse' : 'show all'}</span>}
        </div>
    );
}

/** Un élément du fil ; mémoïsé, il ne se redessine pas à chaque fragment de la réponse en cours. */
export const ItemView = memo(function ItemView({ item }: { item: Item }): ReactElement | null {
    switch (item.kind) {
        case 'user':
            return <UserBubble text={item.text} {...(item.images ? { images: item.images } : {})} />;
        case 'system-note':
            return (
                <details className="system-note">
                    <summary>{item.title}</summary>
                    <pre>{item.text}</pre>
                </details>
            );
        case 'local':
            return <div className="meta local">↳ {item.text}</div>;
        case 'text':
            return (
                <div className="msg assistant">
                    <Markdown text={item.text} />
                </div>
            );
        case 'thinking':
            return (
                <details className="thinking">
                    <summary>thinking</summary>
                    <pre>{item.text}</pre>
                </details>
            );
        case 'tool':
            return <ToolCard tool={item} />;
        case 'init':
            return (
                <div className="meta" title={item.mcp.join('\n')}>
                    session · {item.model} · Claude Code {item.version} · {item.commands} commands · {item.skills} skills
                </div>
            );
        case 'task':
            return (
                <div className={`meta task-line ${item.status === 'failed' ? 'error' : ''}`} title={item.summary || undefined}>
                    {item.status === 'started' ? '↗ started in background' : item.status === 'completed' ? '✓ finished in background' : item.status === 'failed' ? '✗ failed in background' : '■ stopped'}: {item.description}
                    {item.summary && item.status !== 'started' && <span className="muted"> · {item.summary.length > 160 ? `${item.summary.slice(0, 160)}…` : item.summary}</span>}
                </div>
            );
        case 'compact':
            return (
                <div className="meta">
                    context compacted · {item.preTokens.toLocaleString('en-GB')} → {item.postTokens?.toLocaleString('en-GB') ?? '?'} tokens
                </div>
            );
        case 'result':
            return (
                <div className={`meta ${item.subtype === 'success' ? '' : 'error'}`}>
                    {item.subtype === 'success' ? 'turn finished' : item.subtype} · {(item.durationMs / 1000).toFixed(1)} s · {item.numTurns} turn{item.numTurns !== 1 ? 's' : ''} · ${item.costUsd.toFixed(3)}
                    {item.errors.length > 0 && <pre>{item.errors.join('\n')}</pre>}
                </div>
            );
        default:
            return null;
    }
});

export function MessageList({ view, run }: { view: RunView; run: Run }): ReactElement {
    const items = useMemo(() => buildItems(view.messages), [view.messages]);
    const editableFrom = useMemo(() => firstEditable(items), [items]);
    const busy = run.state === 'running' || run.state === 'waiting' || run.state === 'starting';
    const container = useRef<HTMLDivElement>(null);
    const [atBottom, setAtBottom] = useState(true);

    const onScroll = (): void => {
        const el = container.current;
        if (!el) return;
        setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
    };

    const scrollToBottom = (): void => {
        const el = container.current;
        if (el) el.scrollTop = el.scrollHeight;
        setAtBottom(true);
    };

    // Suit le fil tant qu'on est en bas ; sinon on laisse l'utilisateur lire.
    useEffect(() => {
        const el = container.current;
        if (el && atBottom) el.scrollTop = el.scrollHeight;
    }, [items, view.partial, view.partialTool, view.asks.length, atBottom]);

    return (
        <div className="messages-wrap">
            <div className="messages" ref={container} onScroll={onScroll}>
                {!view.loaded && items.length === 0 && <div className="muted pad">loading session…</div>}
                {items.map((item, i) =>
                    item.kind === 'user' && item.uuid && i >= editableFrom ? (
                        <EditableMessage key={item.key} runId={run.id} uuid={item.uuid} text={item.text} images={item.images} busy={busy} following={() => items.slice(i + 1)}>
                            <ItemView item={item} />
                        </EditableMessage>
                    ) : (
                        <ItemView key={item.key} item={item} />
                    ),
                )}
                {view.partial && (
                    <div className="msg assistant streaming">
                        <Markdown text={view.partial} />
                    </div>
                )}
                {view.partialTool && <div className="meta">calling {view.partialTool}…</div>}
            </div>
            {!atBottom && (
                <button className="scroll-down" onClick={scrollToBottom} title="Scroll to bottom">
                    ↓
                </button>
            )}
        </div>
    );
}
