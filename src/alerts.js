// Optional notifications. Works with Slack/Discord/Teams-style incoming webhooks (or anything that accepts JSON).
export function makeAlerts(cfg) {
  async function post(url, body) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) console.warn(`[alerts] webhook responded ${res.status}`);
    } catch (e) {
      console.warn('[alerts] webhook failed:', e.message);
    }
  }

  return {
    async send(title, details) {
      if (!cfg.alertWebhookUrl) return;
      const text = `${title}\n${details}`.slice(0, 1800);
      // `text` = Slack, `content` = Discord
      await post(cfg.alertWebhookUrl, { text, content: text });
    },
    /** Dead-man's-switch ping (healthchecks.io, Uptime Kuma push monitor, ...). */
    async heartbeat() {
      if (!cfg.heartbeatUrl) return;
      try {
        await fetch(cfg.heartbeatUrl, { signal: AbortSignal.timeout(10_000) });
      } catch (e) {
        console.warn('[heartbeat] failed:', e.message);
      }
    },
  };
}
