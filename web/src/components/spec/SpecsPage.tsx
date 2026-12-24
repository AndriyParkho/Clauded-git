import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { useStore } from '../../store';
import { stateDot } from '../Tabs';
import type { Run } from '../../../../shared/protocol';
import { retryAction, useRetry } from '../ErrorBox';

const OTHER = 'other';

function ago(iso: string): string {
    const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

const home = (path: string): string => path.replace(/^\/Users\/[^/]+/, '~');

/**
 * Page Spec : démarrer une spec dans un dépôt ou un nouveau dossier, et retrouver les précédentes
 * (fermer l'onglet d'une spec la garde ici, reprenable).
 */
export function SpecsPage(): ReactElement {
    const allRepos = useStore((s) => s.repos);
    const repos = allRepos.filter((r) => r.enabled);
    const upsertRun = useStore((s) => s.upsertRun);
    const setActive = useStore((s) => s.setActive);
    const setDraft = useStore((s) => s.setDraft);
    const notify = useStore((s) => s.notify);
    const openRuns = useStore((s) => s.runs);
    const [where, setWhere] = useState<string>('');
    const [folder, setFolder] = useState('');
    const [file, setFile] = useState('SPEC.html');
    const [busy, setBusy] = useState(false);
    const [specs, setSpecs] = useState<Run[] | null>(null);

    const [attempt, retry] = useRetry();
    useEffect(() => {
        api.specs()
            .then(setSpecs)
            .catch((e: unknown) => notify(String(e), { action: retryAction(retry) }));
    }, [notify, openRuns.length, attempt, retry]);

    useEffect(() => {
        if (!where && repos[0]) setWhere(String(repos[0].id));
    }, [where, repos]);

    const start = async (): Promise<void> => {
        setBusy(true);
        try {
            const { run, draft } = await api.startSpec(where === OTHER ? { cwd: folder, file } : { repoId: Number(where), file });
            upsertRun(run);
            setDraft(run.id, draft);
            setActive(run.id);
        } catch (error) {
            notify(String(error));
        } finally {
            setBusy(false);
        }
    };

    const open = async (run: Run): Promise<void> => {
        try {
            upsertRun(run.archived ? await api.openRun(run.id) : run);
            setActive(run.id);
        } catch (error) {
            notify(String(error));
        }
    };

    const live = new Map(openRuns.map((r) => [r.id, r]));

    return (
        <div className="page">
            <h2>Spec</h2>
            <p className="muted spec-intro">
                A Claude Code chat on the left, the spec rendered live on the right (an HTML page, like an artifact, or markdown for a .md file; comparable versions). Select a passage to comment on it: the comment goes with your next message. When
                the spec is ready, Claude splits it into issues, you correct the split, and the app creates the issues on GitHub (parent, sub-issues, “blocked by”) and starts implementing them. The spec file is a working document kept by the app, outside the repository (Export in its tab to save it elsewhere).
            </p>
            <div className="form-row">
                <select value={where} onChange={(e) => setWhere(e.target.value)}>
                    {repos.map((r) => (
                        <option key={r.id} value={r.id}>
                            {r.owner ? `${r.owner}/${r.name}` : home(r.path)}
                        </option>
                    ))}
                    <option value={OTHER}>Other folder…</option>
                </select>
                {where === OTHER && <input value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="~/dev/my-idea (created if missing)" />}
                <select value={file} onChange={(e) => setFile(e.target.value)} title="The spec file is kept in the app data (~/.clauded-git/specs), not in the repository: one per spec, exportable from its tab">
                    <option value="SPEC.html">HTML page</option>
                    <option value="SPEC.md">Markdown</option>
                </select>
                <button className="primary" disabled={busy || !where || (where === OTHER && !folder.trim())} onClick={() => void start()}>
                    New spec
                </button>
            </div>

            <h3>Specs</h3>
            {!specs && <div className="muted">loading…</div>}
            {specs?.length === 0 && <div className="muted">No specs yet.</div>}
            {specs && specs.length > 0 && (
                <table className="table">
                    <tbody>
                        {specs.map((spec) => {
                            const current = live.get(spec.id) ?? spec;
                            return (
                                <tr key={spec.id}>
                                    <td>{current.archived ? <span className="dot dot-closed" title="tab closed" /> : stateDot(current.state)}</td>
                                    <td>{current.title}</td>
                                    <td className="mono muted">{home(current.specPath ?? current.cwd)}</td>
                                    <td className="muted">{ago(current.updatedAt)}</td>
                                    <td>
                                        <button className="small" onClick={() => void open(current)}>
                                            {current.archived ? 'Resume' : 'Open'}
                                        </button>
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
        </div>
    );
}
