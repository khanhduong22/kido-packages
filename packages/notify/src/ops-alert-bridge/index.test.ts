import { describe, it, expect } from 'bun:test';
import {
  AlertTransformer,
  detectAlertSource,
  normalizeStatus,
  normalizeSeverity,
  TelegramChannel,
  DiscordChannel,
  SlackChannel,
  escapeHtml,
  createAlertBridgeHandler,
  CanonicalAlert,
  AlertChannel,
  ChannelSendResult,
} from './index';

describe('@kido/ops-alert-bridge Test Suite', () => {
  describe('1. AlertTransformer & Payload Normalization', () => {
    it('should normalize status and severity correctly', () => {
      expect(normalizeStatus('firing')).toBe('firing');
      expect(normalizeStatus('down')).toBe('firing');
      expect(normalizeStatus('resolved')).toBe('resolved');
      expect(normalizeStatus('up')).toBe('resolved');
      expect(normalizeStatus(1)).toBe('resolved');
      expect(normalizeStatus(0)).toBe('firing');

      expect(normalizeSeverity('critical')).toBe('critical');
      expect(normalizeSeverity('fatal')).toBe('critical');
      expect(normalizeSeverity('warning')).toBe('warning');
      expect(normalizeSeverity('info')).toBe('info');
      expect(normalizeSeverity(undefined, 'firing')).toBe('critical');
      expect(normalizeSeverity(undefined, 'resolved')).toBe('info');
    });

    it('should detect source from payload shape', () => {
      expect(detectAlertSource({ heartbeat: {}, monitor: {} })).toBe('uptime_kuma');
      expect(detectAlertSource({ alerts: [{ labels: {}, annotations: {} }] })).toBe('alertmanager');
      expect(detectAlertSource({ alertName: 'Test', state: 'FIRING' })).toBe('signoz');
      expect(detectAlertSource({ message: 'Hello' })).toBe('generic');
    });

    it('should transform Prometheus / Alertmanager webhook payload', () => {
      const promPayload = {
        receiver: 'web.hook',
        status: 'firing',
        alerts: [
          {
            status: 'firing',
            labels: {
              alertname: 'HighCpuLoad',
              severity: 'critical',
              service: 'checkout-api',
              instance: 'prod-edge-01',
            },
            annotations: {
              summary: 'CPU usage > 90% for 5m',
              description: 'Host CPU is at 95% sustained',
            },
            startsAt: '2026-10-05T10:00:00Z',
            generatorURL: 'https://prometheus.khanhdp.com/graph?g0.expr=cpu_load',
          },
        ],
      };

      const alerts = AlertTransformer.transform(promPayload);
      expect(alerts.length).toBe(1);
      const a = alerts[0];
      expect(a.status).toBe('firing');
      expect(a.severity).toBe('critical');
      expect(a.title.includes('[FIRING] HighCpuLoad (checkout-api)')).toBe(true);
      expect(a.summary).toBe('CPU usage > 90% for 5m');
      expect(a.description).toBe('Host CPU is at 95% sustained');
      expect(a.service).toBe('checkout-api');
      expect(a.source).toBe('alertmanager');
      expect(a.url?.includes('prometheus.khanhdp.com')).toBe(true);
    });

    it('should transform Prometheus resolved alert', () => {
      const promResolved = {
        status: 'resolved',
        alerts: [
          {
            status: 'resolved',
            labels: { alertname: 'HighCpuLoad', severity: 'warning', service: 'caddy' },
            annotations: { summary: 'CPU returned to normal' },
            startsAt: '2026-10-05T10:00:00Z',
            endsAt: '2026-10-05T10:10:00Z',
          },
        ],
      };

      const alerts = AlertTransformer.transform(promResolved);
      expect(alerts.length).toBe(1);
      expect(alerts[0].status).toBe('resolved');
      expect(alerts[0].title.includes('[RESOLVED]')).toBe(true);
      expect(alerts[0].endsAt).toBe('2026-10-05T10:10:00Z');
    });

    it('should transform Uptime Kuma down and up alerts', () => {
      // Down alert
      const kumaDownPayload = {
        heartbeat: {
          status: 0,
          msg: 'Connection timed out after 3000ms',
          ping: null,
          time: '2026-10-05 10:15:00.000',
        },
        monitor: {
          id: 5,
          name: 'Beszel Hub',
          url: 'https://beszel.khanhdp.com',
          type: 'http',
        },
        msg: '[🔴 Down] [Beszel Hub] Connection timed out',
      };

      const alertsDown = AlertTransformer.transform(kumaDownPayload);
      expect(alertsDown.length).toBe(1);
      expect(alertsDown[0].status).toBe('firing');
      expect(alertsDown[0].severity).toBe('critical');
      expect(alertsDown[0].service).toBe('Beszel Hub');
      expect(alertsDown[0].title.includes('Service Outage: Beszel Hub')).toBe(true);
      expect(alertsDown[0].summary.includes('Connection timed out')).toBe(true);
      expect(alertsDown[0].url).toBe('https://beszel.khanhdp.com');

      // Up alert
      const kumaUpPayload = {
        heartbeat: {
          status: 1,
          msg: '200 OK',
          ping: 35,
          time: '2026-10-05 10:18:00.000',
        },
        monitor: {
          id: 5,
          name: 'Beszel Hub',
          url: 'https://beszel.khanhdp.com',
          type: 'http',
        },
      };

      const alertsUp = AlertTransformer.transform(kumaUpPayload);
      expect(alertsUp.length).toBe(1);
      expect(alertsUp[0].status).toBe('resolved');
      expect(alertsUp[0].severity).toBe('info');
      expect(alertsUp[0].title.includes('Service Recovered: Beszel Hub')).toBe(true);
      expect(alertsUp[0].summary.includes('ping: 35ms')).toBe(true);
    });

    it('should transform SigNoz webhook format', () => {
      const signozPayload = {
        alertName: 'PostgresHighLatency',
        state: 'FIRING',
        severity: 'critical',
        service: 'postgres-db',
        summary: 'Query latency p95 > 200ms',
        ruleUrl: 'https://signoz.khanhdp.com/alerts/123',
      };

      const alerts = AlertTransformer.transform(signozPayload);
      expect(alerts.length).toBe(1);
      expect(alerts[0].status).toBe('firing');
      expect(alerts[0].source).toBe('signoz');
      expect(alerts[0].service).toBe('postgres-db');
      expect(alerts[0].url).toBe('https://signoz.khanhdp.com/alerts/123');
    });

    it('should transform generic payload gracefully', () => {
      const genericPayload = {
        title: 'Manual DB Maintenance',
        status: 'ok',
        summary: 'Vacuum analyze completed successfully',
      };

      const alerts = AlertTransformer.transform(genericPayload);
      expect(alerts.length).toBe(1);
      expect(alerts[0].status).toBe('resolved');
      expect(alerts[0].source).toBe('generic');
    });
  });

  describe('2. Notification Channels (Telegram, Discord, Slack)', () => {
    const sampleAlert: CanonicalAlert = {
      id: 'alert_test_123',
      status: 'firing',
      severity: 'critical',
      title: 'Database Disk Full',
      summary: '/var/lib/postgresql disk space at 94%',
      description: 'Runbook: ssh prod-node-01 "df -h" & clean archived WAL',
      service: 'postgresql-prod',
      source: 'alertmanager',
      startsAt: '2026-10-05T10:20:00Z',
      labels: { instance: 'prod-node-01' },
      annotations: {},
      url: 'https://grafana.khanhdp.com/d/db',
    };

    it('should escape HTML correctly for Telegram', () => {
      expect(escapeHtml('<script>alert("xss") & test</script>')).toBe('&lt;script&gt;alert(&quot;xss&quot;) &amp; test&lt;/script&gt;');
    });

    it('should format Telegram HTML and send via customFetch', async () => {
      let sentUrl = '';
      let sentBody: Record<string, unknown> = {};

      const mockFetch: typeof fetch = Object.assign(
        async (url: RequestInfo | URL, init?: RequestInit) => {
          sentUrl = String(url);
          sentBody = JSON.parse(String(init?.body));
          return new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), { status: 200 });
        },
        { preconnect: () => {} }
      );

      const channel = new TelegramChannel({
        botToken: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
        chatId: -100123456789,
        messageThreadId: 42,
        headerPrefix: '[KT-PROD]',
        customFetch: mockFetch,
      });

      const formattedHtml = channel.formatAlertHtml(sampleAlert);
      expect(formattedHtml.includes('🔴 <b>[KT-PROD] [FIRING]')).toBe(true);
      expect(formattedHtml.includes('<b>Service:</b> <code>postgresql-prod</code>')).toBe(true);
      expect(formattedHtml.includes('https://grafana.khanhdp.com/d/db')).toBe(true);

      const results = await channel.send([sampleAlert]);
      expect(results.length).toBe(1);
      expect(results[0].success).toBe(true);
      expect(results[0].channel).toBe('telegram');
      expect(sentUrl.includes('api.telegram.org/bot123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11/sendMessage')).toBe(true);
      expect(sentBody.chat_id).toBe(-100123456789);
      expect(sentBody.message_thread_id).toBe(42);
    });

    it('should format Discord Embed and send via customFetch', async () => {
      let sentBody: Record<string, unknown> = {};

      const mockFetch: typeof fetch = Object.assign(
        async (_url: RequestInfo | URL, init?: RequestInit) => {
          sentBody = JSON.parse(String(init?.body));
          return new Response(null, { status: 204 });
        },
        { preconnect: () => {} }
      );

      const channel = new DiscordChannel({
        webhookUrl: 'https://discord.com/api/webhooks/123/abc',
        username: 'KT Ops Sentry',
        customFetch: mockFetch,
      });

      const embed = channel.formatEmbed(sampleAlert);
      expect(embed.title).toBe('Database Disk Full');
      expect(embed.color).toBe(0xDC2626); // Red for critical firing

      const results = await channel.send([sampleAlert]);
      expect(results[0].success).toBe(true);
      expect(sentBody.username).toBe('KT Ops Sentry');
      expect(Array.isArray(sentBody.embeds)).toBe(true);
    });

    it('should format Slack Block Kit and send via customFetch', async () => {
      let sentBody: Record<string, unknown> = {};

      const mockFetch: typeof fetch = Object.assign(
        async (_url: RequestInfo | URL, init?: RequestInit) => {
          sentBody = JSON.parse(String(init?.body));
          return new Response('ok', { status: 200 });
        },
        { preconnect: () => {} }
      );

      const channel = new SlackChannel({
        webhookUrl: 'https://hooks.slack.com/services/T00/B00/X00',
        channel: '#ops-alerts',
        customFetch: mockFetch,
      });

      const payload = channel.formatPayload(sampleAlert);
      expect(payload.channel).toBe('#ops-alerts');

      const results = await channel.send([sampleAlert]);
      expect(results[0].success).toBe(true);
      expect(sentBody.channel).toBe('#ops-alerts');
    });
  });

  describe('3. Webhook Bridge Handler & Server Integration', () => {
    class MockChannel implements AlertChannel {
      public readonly name = 'mock_channel';
      public sentAlerts: CanonicalAlert[] = [];

      public async send(alerts: CanonicalAlert[]): Promise<ChannelSendResult[]> {
        this.sentAlerts.push(...alerts);
        return alerts.map((a) => ({
          channel: this.name,
          success: true,
          alertId: a.id,
          statusCode: 200,
        }));
      }
    }

    it('should reject non-POST requests with 405 Method Not Allowed', async () => {
      const mockChannel = new MockChannel();
      const bridge = createAlertBridgeHandler({ channels: [mockChannel] });

      const req = new Request('http://localhost:3030/webhook', { method: 'GET' });
      const res = await bridge.handleRequest(req);
      expect(res.status).toBe(405);
    });

    it('should enforce secret authentication when configured', async () => {
      const mockChannel = new MockChannel();
      const bridge = createAlertBridgeHandler({
        secret: 'kido_ops_secret_2026',
        channels: [mockChannel],
      });

      // 1. Missing secret -> 401
      const reqMissing = new Request('http://localhost:3030/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Test' }),
      });
      const resMissing = await bridge.handleRequest(reqMissing);
      expect(resMissing.status).toBe(401);

      // 2. Bearer Authorization -> 200
      const reqBearer = new Request('http://localhost:3030/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer kido_ops_secret_2026',
        },
        body: JSON.stringify({ title: 'Test' }),
      });
      const resBearer = await bridge.handleRequest(reqBearer);
      expect(resBearer.status).toBe(200);

      // 3. X-Webhook-Secret header -> 200
      const reqHeader = new Request('http://localhost:3030/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Secret': 'kido_ops_secret_2026',
        },
        body: JSON.stringify({ title: 'Test' }),
      });
      const resHeader = await bridge.handleRequest(reqHeader);
      expect(resHeader.status).toBe(200);

      // 4. Query param token -> 200
      const reqQuery = new Request('http://localhost:3030/webhook?token=kido_ops_secret_2026', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Test' }),
      });
      const resQuery = await bridge.handleRequest(reqQuery);
      expect(resQuery.status).toBe(200);
    });

    it('should reject malformed JSON with 400', async () => {
      const mockChannel = new MockChannel();
      const bridge = createAlertBridgeHandler({ channels: [mockChannel] });

      const req = new Request('http://localhost:3030/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'invalid-json-content{{{',
      });
      const res = await bridge.handleRequest(req);
      expect(res.status).toBe(400);
    });

    it('should process webhook and trigger onAlert callback', async () => {
      const mockChannel = new MockChannel();
      const alertedItems: CanonicalAlert[] = [];

      const bridge = createAlertBridgeHandler({
        channels: [mockChannel],
        onAlert: (alert) => {
          alertedItems.push(alert);
        },
      });

      const kumaPayload = {
        heartbeat: { status: 0, msg: 'Bad Gateway 502', time: '2026-10-05 10:00:00' },
        monitor: { name: 'Checkout Core API', url: 'https://api.example.com/api/health' },
      };

      const req = new Request('http://localhost:3030/webhook/uptime-kuma', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(kumaPayload),
      });

      const res = await bridge.handleRequest(req);
      expect(res.status).toBe(200);

      const json = (await res.json()) as Record<string, unknown>;
      expect(json.success).toBe(true);
      expect(json.alertsProcessed).toBe(1);
      expect(alertedItems.length).toBe(1);
      expect(alertedItems[0].service).toBe('Checkout Core API');
      expect(mockChannel.sentAlerts.length).toBe(1);
    });

    it('should invoke onError callback when exception happens', async () => {
      let capturedError: Error | null = null;

      const failingChannel: AlertChannel = {
        name: 'failing_channel',
        send: async () => {
          throw new Error('Connection refused by remote peer');
        },
      };

      const bridge = createAlertBridgeHandler({
        channels: [failingChannel],
        onError: (err) => {
          capturedError = err;
        },
      });

      const req = new Request('http://localhost:3030/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Crash Test' }),
      });

      const res = await bridge.handleRequest(req);
      expect(res.status).toBe(500);
      const errObj = capturedError as Error | null;
      expect(errObj !== null).toBeTruthy();
      if (!errObj) throw new Error('Expected capturedError');
      expect(errObj.message).toBe('Connection refused by remote peer');
    });
  });
});
