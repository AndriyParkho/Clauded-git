import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { anchorAt, QuotePopover, type QuoteAnchor } from '../chat/QuoteSelection';

/** Marque des messages de l'iframe, pour ignorer ceux des autres pages. */
const TAG = 'clauded-spec';

/**
 * Script ajouté à la page : l'iframe est en origine opaque, l'app ne peut pas lire sa sélection.
 * La page envoie donc la sélection (texte et position), le défilement (rétabli au rechargement qui
 * suit chaque écriture), les clics (qui ferment la fenêtre de citation) et les lettres tapées
 * pendant qu'un passage est sélectionné (elles vont dans le commentaire).
 */
function bridge(scrollY: number): string {
    return `<script>(() => {
  const post = (m) => parent.postMessage(Object.assign({ tag: '${TAG}' }, m), '*');
  const restore = () => { if (${scrollY} > 0 && scrollY === 0) scrollTo(0, ${scrollY}); };
  addEventListener('load', () => { restore(); setTimeout(restore, 300); setTimeout(restore, 1000); });
  let timer;
  addEventListener('scroll', () => { clearTimeout(timer); timer = setTimeout(() => post({ kind: 'scroll', y: scrollY }), 150); }, { passive: true });
  addEventListener('mousedown', () => post({ kind: 'down' }));
  // Un lien interne (#section) se résout sur l'adresse de l'app, dont la page hérite : on défile ici au
  // lieu d'ouvrir une fenêtre. Un chemin relatif mènerait aussi à l'app : ignoré. Les vrais liens s'ouvrent.
  const onLink = (e) => {
    const link = e.target instanceof Element ? e.target.closest('a[href], area[href]') : null;
    if (!link || e.defaultPrevented || e.button > 1) return;
    const href = (link.getAttribute('href') || '').trim();
    if (/^([a-z][a-z0-9+.-]*:|\\/\\/)/i.test(href)) return;
    e.preventDefault();
    if (!href.startsWith('#')) return;
    let id = href.slice(1);
    try { id = decodeURIComponent(id); } catch {}
    const target = document.getElementById(id) || document.getElementsByName(id)[0];
    if (!target) { if (!id || id === 'top') scrollTo(0, 0); return; }
    for (let d = target.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) d.open = true;
    target.scrollIntoView();
  };
  addEventListener('click', onLink);
  addEventListener('auxclick', onLink);
  addEventListener('mouseup', () => setTimeout(() => {
    const s = getSelection();
    if (!s || s.isCollapsed || !s.rangeCount) return;
    const text = s.toString().replace(/\\n{3,}/g, '\\n\\n').trim();
    if (!text) return;
    const r = s.getRangeAt(0).getBoundingClientRect();
    post({ kind: 'select', text, rect: { top: r.top, bottom: r.bottom, left: r.left } });
  }, 0));
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return post({ kind: 'escape' });
    // Raccourcis de l'app (⌥…, ⌘K, ⌘B, ⌃W) : la page a le focus après un clic, l'app ne les verrait pas.
    const appKey = (e.altKey && !e.metaKey && !e.ctrlKey && e.key !== 'Alt') || ((e.metaKey || e.ctrlKey) && !e.altKey && /^[kbw]$/i.test(e.key));
    if (appKey) { e.preventDefault(); return post({ kind: 'shortcut', key: e.key, code: e.code, altKey: e.altKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey }); }
    const s = getSelection();
    if (s && !s.isCollapsed && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); post({ kind: 'key', key: e.key }); }
  });
})();</script>`;
}

/** Page complète : les liens externes s'ouvrent dans un onglet du navigateur (les internes défilent, voir `bridge`), le script juste avant `</body>`. */
function withBridge(html: string, scrollY: number): string {
    const head = '<base target="_blank">';
    const withHead = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}${head}`) : `${head}${html}`;
    const script = bridge(Math.round(scrollY));
    const end = withHead.search(/<\/body>/i);
    return end === -1 ? `${withHead}${script}` : `${withHead.slice(0, end)}${script}${withHead.slice(end)}`;
}

type BridgeMessage =
    | { tag: typeof TAG; kind: 'scroll'; y: number }
    | { tag: typeof TAG; kind: 'down' | 'escape' }
    | { tag: typeof TAG; kind: 'key'; key: string }
    | { tag: typeof TAG; kind: 'shortcut'; key: string; code: string; altKey: boolean; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }
    | { tag: typeof TAG; kind: 'select'; text: string; rect: { top: number; bottom: number; left: number } };

/**
 * Spec en page HTML, comme un artifact : rendue dans un iframe en bac à sable (scripts permis, sans
 * accès à l'app ni à son API), rechargée à chaque écriture en gardant la position. Sélectionner un
 * passage ouvre la même fenêtre de citation que pour une spec en markdown.
 */
export function HtmlSpec({ runId, source, content }: { runId: number; source: string; content: string }): ReactElement {
    const frame = useRef<HTMLIFrameElement>(null);
    const field = useRef<HTMLTextAreaElement>(null);
    const scroll = useRef(0);
    const [picked, setPicked] = useState<QuoteAnchor | undefined>();
    const [reply, setReply] = useState('');

    // Le défilement courant est lu au moment de l'écriture, sans recharger la page quand il change.
    const srcDoc = useMemo(() => withBridge(content, scroll.current), [content]);

    const close = useCallback((): void => {
        setPicked(undefined);
        setReply('');
    }, []);

    useEffect(() => {
        const onMessage = (event: MessageEvent): void => {
            if (!frame.current || event.source !== frame.current.contentWindow) return;
            const data = event.data as BridgeMessage | undefined;
            if (data?.tag !== TAG) return;
            if (data.kind === 'scroll') scroll.current = data.y;
            else if (data.kind === 'down' || data.kind === 'escape') close();
            else if (data.kind === 'key') {
                setReply((r) => r + data.key);
                field.current?.focus();
            } else if (data.kind === 'shortcut') {
                // Rejoué sur l'iframe : il remonte jusqu'aux écouteurs de `window` (raccourcis, approbation).
                const { tag: _tag, kind: _kind, ...init } = data;
                frame.current.dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }));
            } else if (data.kind === 'select') {
                const box = frame.current.getBoundingClientRect();
                setReply('');
                setPicked(anchorAt(data.text, { top: box.top + data.rect.top, bottom: box.top + data.rect.bottom, left: box.left + data.rect.left }));
            }
        };
        window.addEventListener('message', onMessage);
        return () => window.removeEventListener('message', onMessage);
    }, [close]);

    // Une nouvelle écriture recharge la page : l'ancienne sélection n'existe plus.
    useEffect(close, [content, close]);

    return (
        <div className="spec-frame">
            <iframe ref={frame} title={source} srcDoc={srcDoc} sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals" />
            {picked && (
                <QuotePopover
                    runId={runId}
                    source={source}
                    placeholder="Your comment on this passage"
                    picked={picked}
                    reply={reply}
                    setReply={setReply}
                    anchor={frame.current}
                    onClose={close}
                    fieldRef={field}
                />
            )}
        </div>
    );
}
