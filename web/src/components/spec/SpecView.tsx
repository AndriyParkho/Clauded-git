import type { ReactElement } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../api';
import { useStore, type Panel } from '../../store';
import { ChatView } from '../chat/ChatView';
import { QuoteSelection } from '../chat/QuoteSelection';
import { Markdown } from '../Markdown';
import { OpenMenu } from '../OpenMenu';
import { Icon } from '../Icon';
import { ViewSwitch } from '../ViewSwitch';
import { ImplementIssuesButton, SpecPlanPanel, useSpecPlan } from './SpecPlanPanel';
import { HtmlSpec } from './HtmlSpec';
import { chunkDiff, diffLines } from '../../../../shared/linediff';
import type { Run, SpecFile } from '../../../../shared/protocol';
import { retryAction, useRetry } from '../ErrorBox';

const baseName = (path: string): string => path.split('/').at(-1) ?? path;

/** Spec en page HTML (iframe, comme un artifact) plutôt qu'en markdown. */
const isHtml = (path: string): boolean => /\.html?$/i.test(path);

const time = (iso: string): string => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Charge le fichier de spec de l'onglet ; les écritures suivantes arrivent par websocket. */
function useSpec(runId: number): SpecFile | undefined {
    const spec = useStore((s) => s.specs[runId]);
    const notify = useStore((s) => s.notify);
    const [attempt, retry] = useRetry();
    useEffect(() => {
        api.spec(runId)
            .then((loaded) => useStore.setState((s) => ({ specs: { ...s.specs, [runId]: loaded } })))
            .catch((e: unknown) => notify(String(e), { runId, action: retryAction(retry) }));
    }, [runId, notify, attempt, retry]);
    return spec;
}

function SpecDoc({ run, spec }: { run: Run; spec: SpecFile | undefined }): ReactElement {
    if (!spec) return <div className="muted pad">loading spec…</div>;
    if (spec.content === null) {
        return (
            <div className="muted pad">
                <span className="mono">{spec.path}</span> doesn't exist yet. Describe your idea in the chat: Claude asks its questions, then writes the spec, which shows up here on every write.
            </div>
        );
    }
    if (isHtml(spec.path)) return <HtmlSpec runId={run.id} source={baseName(spec.path)} content={spec.content} />;
    return (
        <QuoteSelection runId={run.id} source={baseName(spec.path)} placeholder="Your comment on this passage" className="spec-doc">
            <Markdown text={spec.content} />
        </QuoteSelection>
    );
}

/** Deux versions du fichier côte à côte en diff ligne à ligne (par défaut : l'avant-dernière et l'actuelle). */
function SpecVersions({ spec }: { spec: SpecFile | undefined }): ReactElement {
    const versions = spec?.versions ?? [];
    const latest = versions.at(-1)?.id;
    const [from, setFrom] = useState<number | null>(null);
    const [to, setTo] = useState<number | null>(null);
    const [contents, setContents] = useState<Record<number, string>>({});
    const notify = useStore((s) => s.notify);

    // Suit la dernière version tant qu'on n'en a pas choisi d'autres.
    const fromId = from ?? versions.at(-2)?.id ?? null;
    const toId = to ?? latest ?? null;

    const [attempt, retry] = useRetry();
    useEffect(() => {
        for (const id of [fromId, toId]) {
            if (id === null || contents[id] !== undefined) continue;
            api.specVersion(id)
                .then(({ content }) => setContents((c) => ({ ...c, [id]: content })))
                .catch((e: unknown) => notify(String(e), { action: retryAction(retry), key: `spec-version-${id}` }));
        }
    }, [fromId, toId, contents, notify, attempt, retry]);

    const chunks = useMemo(() => {
        const before = fromId !== null ? contents[fromId] : undefined;
        const after = toId !== null ? contents[toId] : undefined;
        return before === undefined || after === undefined ? undefined : chunkDiff(diffLines(before, after));
    }, [fromId, toId, contents]);

    if (!spec) return <div className="muted pad">loading…</div>;
    if (versions.length < 2) return <div className="muted pad">Only one version so far: each write to the file adds one, to compare here.</div>;

    const label = (id: number): string => {
        const index = versions.findIndex((v) => v.id === id);
        const v = versions[index];
        return v ? `v${index + 1} · ${time(v.at)} · ${v.lines} line${v.lines !== 1 ? 's' : ''}${v.id === latest ? ' (current)' : ''}` : '';
    };

    return (
        <div className="spec-versions">
            <div className="spec-versions-head">
                <select value={fromId ?? ''} onChange={(e) => setFrom(Number(e.target.value))}>
                    {versions.map((v) => (
                        <option key={v.id} value={v.id}>
                            {label(v.id)}
                        </option>
                    ))}
                </select>
                <span className="muted">→</span>
                <select value={toId ?? ''} onChange={(e) => setTo(Number(e.target.value))}>
                    {versions.map((v) => (
                        <option key={v.id} value={v.id}>
                            {label(v.id)}
                        </option>
                    ))}
                </select>
                {(from !== null || to !== null) && (
                    <button
                        className="link small-link"
                        onClick={() => {
                            setFrom(null);
                            setTo(null);
                        }}
                    >
                        latest change
                    </button>
                )}
            </div>
            {!chunks && <div className="muted pad">loading…</div>}
            {chunks?.length === 1 && chunks[0]?.kind === 'skipped' && <div className="muted pad">No differences.</div>}
            {chunks && (
                <div className="line-diff">
                    {chunks.map((chunk, i) =>
                        chunk.kind === 'skipped' ? (
                            <div key={i} className="line-diff-skip muted">
                                ⋯ {chunk.count} unchanged line{chunk.count !== 1 ? 's' : ''}
                            </div>
                        ) : (
                            chunk.lines.map((line, j) => (
                                <div key={`${i}-${j}`} className={`line-diff-row ${line.kind === '+' ? 'add' : line.kind === '-' ? 'del' : ''}`}>
                                    <span className="line-diff-no">{line.oldLine ?? ''}</span>
                                    <span className="line-diff-no">{line.newLine ?? ''}</span>
                                    <span className="line-diff-text">
                                        {line.kind === ' ' ? ' ' : line.kind} {line.text}
                                    </span>
                                </div>
                            ))
                        ),
                    )}
                </div>
            )}
        </div>
    );
}

const TITLES: Partial<Record<Panel, string>> = { spec: 'Spec', versions: 'Versions', plan: 'Issues' };

/** Nom du fichier exporté, tiré du titre de l'onglet (`Spec · Logs et alertes` → `spec-logs-et-alertes.html`). */
function exportName(run: Run, path: string): string {
    const ext = /\.[a-z0-9]+$/i.exec(path)?.[0] ?? '.html';
    const slug = run.title
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return `${slug || 'spec'}${ext}`;
}

/** Télécharge la spec : le fichier vit dans les données de l'app, hors du dépôt. */
function exportSpec(run: Run, spec: SpecFile): void {
    if (spec.content == null) return;
    const url = URL.createObjectURL(new Blob([spec.content], { type: isHtml(spec.path) ? 'text/html' : 'text/markdown' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = exportName(run, spec.path);
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Onglet spec : le chat, et à côté la spec en direct, ses versions ou son découpage en issues. */
export function SpecView({ run }: { run: Run }): ReactElement {
    const stored = useStore((s) => s.panels[run.id]);
    const setPanel = useStore((s) => s.setPanel);
    const spec = useSpec(run.id);
    const plan = useSpecPlan(run.id);
    // Par défaut, la spec est affichée ; `null` = panneau fermé.
    const panel = stored === undefined ? 'spec' : stored;
    const toggle = (next: Panel): void => setPanel(run.id, panel === next ? null : next);
    const lastWrite = spec?.versions.at(-1)?.at;

    const views = (
        <ViewSwitch<Panel>
            value={panel}
            onChange={toggle}
            options={(['spec', 'versions', 'plan'] as const).map((p) => ({ value: p, label: p === 'versions' && spec ? `Versions ${spec.versions.length}` : (TITLES[p] ?? p) }))}
        />
    );
    const actions = (
        <>
            <button disabled={spec?.content == null} onClick={() => spec && exportSpec(run, spec)} title={spec ? `Download the spec (${spec.path})` : undefined}>
                Export
            </button>
            <OpenMenu path={run.cwd} runId={run.id} />
            {/* Volet Issues ouvert : le bouton y est déjà. */}
            {plan && panel !== 'plan' && <ImplementIssuesButton plan={plan} primary />}
        </>
    );

    const subtitle = spec && (
        <span className="muted mono">
            {baseName(spec.path)}
            {lastWrite ? ` · written ${time(lastWrite)}` : ' · not written yet'}
        </span>
    );

    // La page HTML défile dans son iframe, qui remplit le volet.
    const framed = panel === 'spec' && spec?.content != null && isHtml(spec.path);
    const content = panel === 'spec' ? <SpecDoc run={run} spec={spec} /> : panel === 'versions' ? <SpecVersions spec={spec} /> : panel === 'plan' ? <SpecPlanPanel run={run} /> : null;

    return (
        <ChatView
            run={run}
            views={views}
            actions={actions}
            subtitle={subtitle}
            wide={panel === 'versions' || panel === 'plan'}
            panel={
                panel &&
                content && (
                    <>
                        <div className="panel-head">
                            <span>
                                {TITLES[panel]}
                                {panel === 'spec' && <span className="muted spec-hint"> · select a passage to comment on it</span>}
                            </span>
                            <button className="icon-button" onClick={() => setPanel(run.id, null)} title="Close the panel" aria-label="Close the panel">
                                <Icon name="x" size={14} />
                            </button>
                        </div>
                        <div className={`panel-body${framed ? ' panel-body-frame' : ''}`}>{content}</div>
                    </>
                )
            }
        />
    );
}
