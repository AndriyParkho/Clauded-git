/*
 * Service worker de Clauded GIT : il ne sert qu'aux notifications de demande de permission, pour
 * pouvoir les approuver ou les refuser depuis la notification (boutons « Approve » / « Deny »), sans
 * revenir sur la fenêtre. Aucun cache : la page se charge toujours depuis le serveur.
 */

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

async function answer(data, allow) {
    try {
        const response = await fetch(`/api/runs/${data.runId}/asks/${encodeURIComponent(data.askId)}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ allow }),
        });
        if (response.ok) return;
        const body = await response.json().catch(() => ({}));
        await self.registration.showNotification('Clauded GIT', { body: body.error || `The server refused the answer (${response.status}).`, tag: `clauded-ask-error-${data.askId}` });
    } catch {
        await self.registration.showNotification('Clauded GIT', { body: 'Server unreachable: the request is still waiting.', tag: `clauded-ask-error-${data.askId}` });
    }
}

async function focusApp(data) {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = windows[0];
    if (client) {
        await client.focus();
        client.postMessage({ type: 'open', runId: data.runId });
        return;
    }
    await self.clients.openWindow('/');
}

self.addEventListener('notificationclick', (event) => {
    const data = event.notification.data || {};
    event.notification.close();
    if (data.askId && (event.action === 'approve' || event.action === 'deny')) {
        event.waitUntil(answer(data, event.action === 'approve'));
        return;
    }
    event.waitUntil(focusApp(data));
});
