import type { ReactElement } from 'react';
import { useMemo, useState } from 'react';
import { api } from '../api';
import { useStore } from '../store';
import { Icon } from './Icon';
import { Menu, MenuLabel, MenuSeparator } from './Menu';
import type { AutoTag, Run } from '../../../shared/protocol';

/**
 * Tags d'un onglet : ceux de l'app (avancement de la PR, CI, merges ; couleur selon l'état) puis ceux
 * posés à la main. Dans le rail, quelques-uns seulement ; dans l'en-tête du chat, tous, et le menu
 * pour en poser.
 */

type Chip = { key: string; label: string; className: string; title: string };

function chips(run: Run): Chip[] {
    return [
        ...run.autoTags.map((t: AutoTag) => ({ key: `auto-${t.group}`, label: t.label, className: `run-tag tone-${t.tone}`, title: `${t.detail}\nSet by the app (${new Date(t.at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })})` })),
        ...run.tags.map((t) => ({ key: `tag-${t}`, label: t, className: 'run-tag manual', title: `${t}\nYour tag: change it in the chat header (Tags)` })),
    ];
}

/** Pastilles des tags ; `limit` : au-delà, une pastille « +n » qui liste les autres au survol. */
export function TagChips({ run, limit }: { run: Run; limit?: number }): ReactElement | null {
    const all = chips(run);
    if (all.length === 0) return null;
    const shown = limit !== undefined && all.length > limit ? all.slice(0, limit - 1) : all;
    const rest = all.slice(shown.length);
    return (
        <span className="run-tags">
            {shown.map((c) => (
                <span key={c.key} className={c.className} title={c.title}>
                    {c.label}
                </span>
            ))}
            {rest.length > 0 && (
                <span className="run-tag more" title={rest.map((c) => c.label).join('\n')}>
                    +{rest.length}
                </span>
            )}
        </span>
    );
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

interface TagEditor {
    /** Tags enregistrés (☆), proposés partout. */
    saved: string[];
    /** Tags posés sur un onglet ouvert mais pas enregistrés : ceux de cet onglet d'abord. Ils disparaissent seuls. */
    inUse: string[];
    has: (tag: string) => boolean;
    toggle: (tag: string) => void;
    /** Pose un tag tapé sur cet onglet seulement. */
    add: (tag: string) => void;
    /** Garde le tag dans la liste enregistrée. */
    keep: (tag: string) => void;
    /** Retire le tag de la liste ; les onglets qui le portent le gardent. */
    forget: (tag: string) => void;
}

/**
 * Tags d'un onglet pour les menus. Un tag tapé ne va que sur cet onglet : il reste proposé (« In use »)
 * tant qu'un onglet ouvert le porte, puis disparaît. ☆ le garde dans la liste, × l'en retire.
 */
function useTagEditor(run: Run): TagEditor {
    const runs = useStore((s) => s.runs);
    const saved = useStore((s) => s.tagList);
    const upsertRun = useStore((s) => s.upsertRun);
    const notify = useStore((s) => s.notify);

    const inUse = useMemo(() => {
        const list: string[] = [];
        for (const tag of [...run.tags, ...runs.flatMap((r) => r.tags)]) {
            if (!saved.some((t) => same(t, tag)) && !list.some((t) => same(t, tag))) list.push(tag);
        }
        return list;
    }, [runs, run.tags, saved]);

    const has = (tag: string): boolean => run.tags.some((t) => same(t, tag));
    const save = async (tags: string[]): Promise<void> => {
        try {
            upsertRun(await api.setTags(run.id, tags));
        } catch (error) {
            notify(String(error), run.id);
        }
    };
    const saveList = async (tags: string[]): Promise<void> => {
        try {
            useStore.setState({ tagList: (await api.setTagList(tags)).tags });
        } catch (error) {
            notify(String(error), run.id);
        }
    };
    return {
        saved,
        inUse,
        has,
        toggle: (tag) => void save(has(tag) ? run.tags.filter((t) => !same(t, tag)) : [...run.tags, tag]),
        add: (tag) => {
            const value = tag.trim();
            if (value && !has(value)) void save([...run.tags, value]);
        },
        keep: (tag) => void saveList([...saved, tag]),
        forget: (tag) => void saveList(saved.filter((t) => !same(t, tag))),
    };
}

/** Champ « New tag… » : ↵ pose le tag tapé sur cet onglet. */
function NewTagField({ onAdd }: { onAdd: (tag: string) => void }): ReactElement {
    const [text, setText] = useState('');
    return (
        <form
            className="command-form tag-menu-form"
            onSubmit={(e) => {
                e.preventDefault();
                onAdd(text);
                setText('');
            }}
        >
            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="New tag (this tab only)…" aria-label="New tag, for this tab only" maxLength={40} />
        </form>
    );
}

/** Bouton secondaire d'un tag : × l'oublie (enregistré), ☆ le garde (en usage). */
function TagAction({ tag, saved, editor }: { tag: string; saved: boolean; editor: TagEditor }): ReactElement {
    return saved ? (
        <button type="button" className="tag-action" onClick={() => editor.forget(tag)} title={`Remove “${tag}” from the saved list (tabs that have it keep it)`} aria-label={`Remove ${tag} from the saved list`}>
            <Icon name="x" size={11} />
        </button>
    ) : (
        <button type="button" className="tag-action" onClick={() => editor.keep(tag)} title={`Keep “${tag}” in the saved list`} aria-label={`Keep ${tag} in the saved list`}>
            ☆
        </button>
    );
}

/**
 * Tags d'un onglet en version compacte, pour le menu clic droit du rail : une rangée de pastilles à
 * cocher (le menu reste ouvert), × ou ☆ au survol, et le champ pour en poser un.
 */
export function TagPicker({ run }: { run: Run }): ReactElement {
    const editor = useTagEditor(run);
    const chip = (tag: string, saved: boolean): ReactElement => (
        <span key={tag} className={`tag-pick-wrap ${editor.has(tag) ? 'checked' : ''} ${saved ? '' : 'one-off'}`}>
            <button type="button" role="menuitemcheckbox" aria-checked={editor.has(tag)} className="tag-pick" onClick={() => editor.toggle(tag)} title={editor.has(tag) ? 'Remove this tag from the tab' : 'Add this tag to the tab'}>
                {editor.has(tag) && <Icon name="check" size={10} />}
                {tag}
            </button>
            <TagAction tag={tag} saved={saved} editor={editor} />
        </span>
    );
    return (
        <div className="tag-picker">
            <div className="tag-picker-chips">
                {editor.saved.map((tag) => chip(tag, true))}
                {editor.inUse.map((tag) => chip(tag, false))}
            </div>
            <NewTagField onAdd={editor.add} />
        </div>
    );
}

/** Menu « Tags » de l'en-tête : enregistrés, en usage, et le champ pour en poser un. */
export function TagMenu({ run }: { run: Run }): ReactElement {
    const editor = useTagEditor(run);
    const row = (tag: string, saved: boolean): ReactElement => (
        <div key={tag} className="tag-row">
            <button role="menuitemcheckbox" aria-checked={editor.has(tag)} className={`tag-menu-item ${editor.has(tag) ? 'checked' : ''}`} onClick={() => editor.toggle(tag)}>
                <Icon name={editor.has(tag) ? 'check' : 'plus'} size={12} /> {tag}
            </button>
            <TagAction tag={tag} saved={saved} editor={editor} />
        </div>
    );

    return (
        <Menu label={run.tags.length ? undefined : 'Tag'} icon="tag" small closeOnClick={false} title="Tags of this tab: yours (stand by, reviewed…) next to the ones the app sets (PR, CI, merges)" className="tag-menu">
            {run.autoTags.length > 0 && (
                <>
                    <MenuLabel>Set by the app</MenuLabel>
                    {run.autoTags.map((t) => (
                        <div key={t.group} className="tag-menu-auto">
                            <span className={`run-tag tone-${t.tone}`}>{t.label}</span>
                            <span className="muted">{t.detail}</span>
                        </div>
                    ))}
                    <MenuSeparator />
                </>
            )}
            <MenuLabel>Saved tags</MenuLabel>
            {editor.saved.length === 0 && <div className="muted tag-menu-empty">None: ☆ a tag below to keep it here.</div>}
            {editor.saved.map((tag) => row(tag, true))}
            {editor.inUse.length > 0 && (
                <>
                    <MenuLabel>In use, not saved</MenuLabel>
                    {editor.inUse.map((tag) => row(tag, false))}
                </>
            )}
            <NewTagField onAdd={editor.add} />
        </Menu>
    );
}

/** En-tête du chat : tous les tags, et le menu pour poser les siens. */
export function RunTags({ run }: { run: Run }): ReactElement {
    return (
        <span className="run-tags-bar">
            <TagChips run={run} />
            <TagMenu run={run} />
        </span>
    );
}
