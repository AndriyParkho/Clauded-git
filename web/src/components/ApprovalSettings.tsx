import '../styles/approvals.css';
import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { useStore } from '../store';
import { send } from '../ws';

/**
 * Réglages → Approvals : l'auto-approbation globale. Chaque onglet peut choisir autrement dans le
 * menu des permissions de sa barre d'état.
 */
export function ApprovalSettings(): ReactElement | null {
    const approval = useStore((s) => s.approval);
    const [min, setMin] = useState(String(approval?.minSeconds ?? ''));
    const [max, setMax] = useState(String(approval?.maxSeconds ?? ''));
    useEffect(() => {
        if (!approval) return;
        setMin(String(approval.minSeconds));
        setMax(String(approval.maxSeconds));
    }, [approval]);
    if (!approval) return null;
    const save = (): void => {
        const minSeconds = Number(min);
        const maxSeconds = Number(max);
        if (!Number.isFinite(minSeconds) || !Number.isFinite(maxSeconds)) return;
        send({ type: 'setApproval', settings: { ...approval, minSeconds, maxSeconds } });
    };
    return (
        <div className="approval-pref">
            <label className="notif-pref-row">
                <input type="checkbox" role="switch" className="notif-switch" checked={approval.auto} onChange={(e) => send({ type: 'setApproval', settings: { ...approval, auto: e.target.checked } })} />
                Auto-approve permission requests (Bash, edits, MCP tools) in every tab
            </label>
            <div className="approval-pref-range">
                after a random wait between
                <input type="number" min={0} max={600} step={0.5} value={min} onChange={(e) => setMin(e.target.value)} onBlur={save} aria-label="Minimum wait in seconds" />
                and
                <input type="number" min={0} max={600} step={0.5} value={max} onChange={(e) => setMax(e.target.value)} onBlur={save} aria-label="Maximum wait in seconds" />
                seconds
            </div>
            <p className="notif-pref-hint">Default for every tab. A tab can choose otherwise in the permission menu of its status bar. Off, every request waits for you: ↵ approves the one shown at the top, and the notification has Approve / Deny buttons.</p>
        </div>
    );
}
