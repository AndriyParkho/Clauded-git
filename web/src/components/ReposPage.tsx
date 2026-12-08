import type { ReactElement } from 'react';
import { useState } from 'react';
import { api } from '../api';
import { useStore } from '../store';
import { BrunoButton } from './BrunoButton';
import { CleanupButton } from './CleanupDialog';
import { EnglishCoachSetting } from './chat/EnglishCoach';
import { ApprovalSettings } from './ApprovalSettings';
import { GuideButton } from './GuideDialog';

export function ReposPage(): ReactElement {
    const repos = useStore((s) => s.repos);
    const setRepos = useStore((s) => s.setRepos);
    const notify = useStore((s) => s.notify);
    const upsertRun = useStore((s) => s.upsertRun);
    const setActive = useStore((s) => s.setActive);
    const [path, setPath] = useState('');
    const [root, setRoot] = useState('~/Documents/github');
    const [busy, setBusy] = useState(false);
    const [report, setReport] = useState('');

    const refresh = async (): Promise<void> => setRepos(await api.repos());

    const add = async (): Promise<void> => {
        if (!path.trim()) return;
        setBusy(true);
        try {
            const result = await api.addRepo(path.trim());
            setReport(result.status === 'added' ? `Added: ${result.repo.path}` : `Already registered: ${result.repo.path}`);
            setPath('');
            await refresh();
        } catch (error) {
            notify(String(error));
        } finally {
            setBusy(false);
        }
    };

    const scan = async (): Promise<void> => {
        if (!root.trim()) return;
        setBusy(true);
        try {
            const result = await api.scanRepos(root.trim());
            setReport(`${result.found.length} repositor${result.found.length !== 1 ? 'ies' : 'y'} found, ${result.added.length} added, ${result.existing.length} already known.`);
            await refresh();
        } catch (error) {
            notify(String(error));
        } finally {
            setBusy(false);
        }
    };

    const toggle = async (id: number, enabled: boolean): Promise<void> => {
        await api.patchRepo(id, { enabled });
        await refresh();
    };

    const remove = async (id: number): Promise<void> => {
        await api.deleteRepo(id);
        await refresh();
    };

    /** Chat dans un dossier ; avec `repoId`, il est rattaché au dépôt (diff, issues, « Implement here »). */
    const chatIn = async (cwd: string, repoId?: number): Promise<void> => {
        try {
            const run = await api.createRun(repoId !== undefined ? { repoId } : { cwd });
            upsertRun(run);
            setActive(run.id);
        } catch (error) {
            notify(String(error));
        }
    };

    return (
        <div className="page">
            <h2>Settings</h2>
            <h3>Writing</h3>
            <EnglishCoachSetting />
            <h3>Approvals</h3>
            <ApprovalSettings />
            <h3>Repositories</h3>
            <div className="form-row">
                <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="Path to a git repository, e.g. ~/dev/my-project" onKeyDown={(e) => e.key === 'Enter' && void add()} />
                <button disabled={busy} onClick={() => void add()}>
                    Add
                </button>
            </div>
            <div className="form-row">
                <input value={root} onChange={(e) => setRoot(e.target.value)} placeholder="Folder to scan, e.g. ~/Documents/github" onKeyDown={(e) => e.key === 'Enter' && void scan()} />
                <button disabled={busy} onClick={() => void scan()}>
                    Scan folder
                </button>
            </div>
            {report && <div className="muted">{report}</div>}
            <table className="table">
                <thead>
                    <tr>
                        <th>Enabled</th>
                        <th>Repository</th>
                        <th>Path</th>
                        <th />
                    </tr>
                </thead>
                <tbody>
                    {repos.map((repo) => (
                        <tr key={repo.id}>
                            <td>
                                <input type="checkbox" checked={repo.enabled} onChange={(e) => void toggle(repo.id, e.target.checked)} />
                            </td>
                            <td>
                                {repo.owner ? `${repo.owner}/${repo.name}` : repo.name}
                                {repo.host && repo.host !== 'github.com' && <span className="muted"> · {repo.host}</span>}
                            </td>
                            <td className="mono">{repo.path}</td>
                            <td className="actions">
                                <button className="small" onClick={() => void chatIn(repo.path, repo.id)}>
                                    chat
                                </button>
                                <GuideButton repo={repo} />
                                {repo.host === 'github.com' && <CleanupButton repo={repo} label="clean up…" />}
                                <BrunoButton repoId={repo.id} path={repo.path} label="Bruno (main)" />
                                <button className="small danger" onClick={() => void remove(repo.id)} title="Remove from the list (nothing is deleted on disk)">
                                    remove
                                </button>
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
            <h3>Free chat</h3>
            <p className="muted">A Claude Code chat in any folder, without registering it as a repository.</p>
            <FreeChat onOpen={chatIn} />
        </div>
    );
}

function FreeChat({ onOpen }: { onOpen: (cwd: string) => Promise<void> }): ReactElement {
    const [cwd, setCwd] = useState('');
    return (
        <div className="form-row">
            <input value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="Working folder" onKeyDown={(e) => e.key === 'Enter' && cwd && void onOpen(cwd)} />
            <button disabled={!cwd} onClick={() => void onOpen(cwd)}>
                Open a chat
            </button>
        </div>
    );
}
