import type { ReactElement, ReactNode } from 'react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon, type IconName } from './Icon';

interface Props {
    /** Texte du bouton ; avec `icon` seul, mettre `title` pour l'accessibilité. */
    label?: ReactNode;
    icon?: IconName;
    title?: string;
    children: ReactNode;
    /** Ouvre le menu vers la gauche (bouton en bord droit). */
    align?: 'left' | 'right';
    /** Ferme le menu au clic sur un bouton du menu (listes d'actions). Désactivé pour les panneaux avec formulaires. */
    closeOnClick?: boolean;
    /** Garde le contenu monté quand le menu est fermé (boutons qui suivent un job, saisies en cours). */
    keepMounted?: boolean;
    className?: string;
    small?: boolean;
    /** Pastille sur le bouton (commande en cours, échec). */
    badge?: ReactNode;
    disabled?: boolean;
}

/**
 * Menu déroulant : ferme au clic extérieur et sur Échap, flèches haut/bas entre les éléments,
 * focus rendu au bouton à la fermeture.
 */
export function Menu({ label, icon, title, children, align = 'left', closeOnClick = true, keepMounted = false, className, small, badge, disabled }: Props): ReactElement {
    const [open, setOpen] = useState(false);
    const root = useRef<HTMLSpanElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const list = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!open) return;
        const outside = (e: MouseEvent): void => {
            if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
        };
        document.addEventListener('mousedown', outside);
        // Premier élément focalisé à l'ouverture, pour enchaîner au clavier.
        list.current?.querySelector<HTMLElement>('button:not(:disabled), a[href], select, input')?.focus({ preventScroll: true });
        return () => document.removeEventListener('mousedown', outside);
    }, [open]);

    // Le menu passe en `position: fixed` à la place où le CSS l'ouvre : un volet qui défile ou rogne
    // (`overflow`) ne peut plus le couper, et il reste dans la fenêtre (recalé à gauche, à droite,
    // ou ouvert vers le haut s'il manque de place en bas).
    useLayoutEffect(() => {
        const el = list.current;
        if (!open || !el) return;
        const place = (): void => {
            for (const prop of ['position', 'left', 'top', 'right', 'bottom', 'margin'] as const) el.style[prop] = '';
            // Position sans l'animation d'entrée (translateY) : offsetLeft/offsetTop ignorent les transformations.
            const parent = (el.offsetParent ?? document.body).getBoundingClientRect();
            const natural = { left: parent.left + el.offsetLeft, top: parent.top + el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
            const anchor = trigger.current?.getBoundingClientRect();
            const margin = 8;
            const maxLeft = window.innerWidth - natural.width - margin;
            const left = Math.max(margin, Math.min(natural.left, maxLeft));
            let top = natural.top;
            if (anchor && top + natural.height > window.innerHeight - margin && top > anchor.top) {
                // Pas la place en dessous : au-dessus du bouton si elle y est, sinon collé en bas de la fenêtre.
                top = anchor.top - 6 - natural.height >= margin ? anchor.top - 6 - natural.height : window.innerHeight - margin - natural.height;
            }
            Object.assign(el.style, { position: 'fixed', left: `${Math.round(left)}px`, top: `${Math.round(Math.max(margin, top))}px`, right: 'auto', bottom: 'auto', margin: '0' });
        };
        place();
        // Le bouton bouge avec le défilement de son volet : le menu le suit.
        const follow = (e: Event): void => {
            if (!(e.target instanceof Node && el.contains(e.target))) place();
        };
        window.addEventListener('resize', place);
        window.addEventListener('scroll', follow, true);
        return () => {
            window.removeEventListener('resize', place);
            window.removeEventListener('scroll', follow, true);
        };
    }, [open]);

    const close = (): void => {
        setOpen(false);
        trigger.current?.focus({ preventScroll: true });
    };

    const onKeyDown = (e: React.KeyboardEvent): void => {
        if (e.key === 'Escape') {
            e.stopPropagation();
            close();
            return;
        }
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        const target = e.target as HTMLElement;
        if (target.tagName === 'SELECT' || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return;
        const items = [...(list.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]') ?? [])];
        if (items.length === 0) return;
        e.preventDefault();
        const index = items.indexOf(document.activeElement as HTMLElement);
        const next = e.key === 'ArrowDown' ? (index + 1) % items.length : (index - 1 + items.length) % items.length;
        items[next]?.focus();
    };

    const onClick = (e: React.MouseEvent): void => {
        if (!closeOnClick) return;
        const button = (e.target as HTMLElement).closest<HTMLElement>('button, a[href]');
        if (button && !button.dataset['keepOpen']) setOpen(false);
    };

    return (
        <span className={`menu ${className ?? ''}`} ref={root} onKeyDown={onKeyDown}>
            <button ref={trigger} className={`menu-trigger ${small ? 'small' : ''} ${open ? 'open' : ''}`} onClick={() => setOpen(!open)} title={title} aria-haspopup="menu" aria-expanded={open} disabled={disabled}>
                {icon && <Icon name={icon} size={15} />}
                {label !== undefined && <span>{label}</span>}
                {badge}
                {label !== undefined && <Icon name="chevronDown" size={13} className="menu-chevron" />}
            </button>
            {(open || keepMounted) && (
                <div ref={list} role="menu" className={`menu-items ${align === 'right' ? 'align-right' : ''}`} hidden={!open} onClick={onClick}>
                    {children}
                </div>
            )}
        </span>
    );
}

/** Titre de section dans un menu. */
export function MenuLabel({ children }: { children: ReactNode }): ReactElement {
    return <div className="menu-label">{children}</div>;
}

export function MenuSeparator(): ReactElement {
    return <div className="menu-separator" role="separator" />;
}
