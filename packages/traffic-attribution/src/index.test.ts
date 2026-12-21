import { describe, it, expect } from 'bun:test';
import {
  isSpeculativePrefetch,
  getPrefetchType,
  getHeaderValue,
  detectTrafficSource,
  isAiTraffic,
  isSocialTraffic,
  selectUnvisitedLinkBitmask,
  parseBitmask,
  serializeBitmask,
  isBitVisited,
  markBitVisited,
  getVisitedIndices,
  getUnvisitedIndices,
  isAllVisited,
  createBitmaskCookieString,
  resolveUtmParams,
  injectUtmParams,
  stripTrackingParameters,
  buildDynamicUtm,
} from './index';

describe('@kido/traffic-attribution Test Suite', () => {
  describe('1. Browser Prefetch & Prerender Filtering', () => {
    it('should detect Sec-Purpose: prefetch', () => {
      const headers = { 'sec-purpose': 'prefetch' };
      expect(isSpeculativePrefetch(headers)).toBe(true);
      expect(getPrefetchType(headers)).toBe('prefetch');
    });

    it('should detect Sec-Purpose: prerender', () => {
      const headers = { 'Sec-Purpose': 'prerender' };
      expect(isSpeculativePrefetch(headers)).toBe(true);
      expect(getPrefetchType(headers)).toBe('prerender');
    });

    it('should detect Purpose: prefetch (Chromium legacy)', () => {
      const headers = { purpose: 'prefetch' };
      expect(isSpeculativePrefetch(headers)).toBe(true);
      expect(getPrefetchType(headers)).toBe('prefetch');
    });

    it('should detect Purpose: preview', () => {
      const headers = { purpose: 'preview' };
      expect(isSpeculativePrefetch(headers)).toBe(true);
      expect(getPrefetchType(headers)).toBe('preview');
    });

    it('should detect X-Moz: prefetch (Firefox speculative)', () => {
      const headers = { 'x-moz': 'prefetch' };
      expect(isSpeculativePrefetch(headers)).toBe(true);
      expect(getPrefetchType(headers)).toBe('prefetch');
    });

    it('should detect X-Purpose: preview & prefetch', () => {
      expect(isSpeculativePrefetch({ 'x-purpose': 'preview' })).toBe(true);
      expect(isSpeculativePrefetch({ 'x-purpose': 'prefetch' })).toBe(true);
    });

    it('should detect X-Prerender: 1', () => {
      const headers = { 'x-prerender': '1' };
      expect(isSpeculativePrefetch(headers)).toBe(true);
      expect(getPrefetchType(headers)).toBe('prerender');
    });

    it('should return false for regular user navigation requests', () => {
      const headers = {
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
        accept: 'text/html,application/xhtml+xml',
        referer: 'https://google.com',
      };
      expect(isSpeculativePrefetch(headers)).toBe(false);
      expect(getPrefetchType(headers)).toBeNull();
    });

    it('should work with Web Standard Headers API and Maps', () => {
      const headers = new Headers();
      headers.set('Sec-Purpose', 'prefetch');
      expect(isSpeculativePrefetch(headers)).toBe(true);

      const map = new Map<string, string>();
      map.set('Purpose', 'prefetch');
      expect(isSpeculativePrefetch(map)).toBe(true);
    });

    it('should handle null, undefined, or empty headers safely', () => {
      expect(isSpeculativePrefetch(null)).toBe(false);
      expect(isSpeculativePrefetch(undefined)).toBe(false);
      expect(isSpeculativePrefetch({})).toBe(false);
      expect(getHeaderValue(null, 'any')).toBeNull();
    });
  });

  describe('2. Intelligent Traffic Source Attribution & AI Agent Detection', () => {
    // A. AI Agents
    it('should detect ChatGPT from referer and user-agent', () => {
      const res1 = detectTrafficSource({ referer: 'https://chatgpt.com/' });
      expect(res1.channel).toBe('ai_agent');
      expect(res1.platform).toBe('chatgpt');
      expect(res1.isAiAgent).toBe(true);
      expect(isAiTraffic(res1)).toBe(true);

      const res2 = detectTrafficSource({ userAgent: 'Mozilla/5.0 AppleWebKit/537.36 (compatible; GPTBot/1.2)' });
      expect(res2.channel).toBe('ai_agent');
      expect(res2.platform).toBe('chatgpt');
      expect(res2.isBot).toBe(true);
    });

    it('should detect Claude / Anthropic from referer and user-agent', () => {
      const res1 = detectTrafficSource({ referer: 'https://claude.ai/chat/123' });
      expect(res1.channel).toBe('ai_agent');
      expect(res1.platform).toBe('claude');
      expect(res1.isAiAgent).toBe(true);

      const res2 = detectTrafficSource({ userAgent: 'ClaudeBot/1.0; +claudebot@anthropic.com' });
      expect(res2.platform).toBe('claude');
    });

    it('should detect Gemini / Google AI', () => {
      const res1 = detectTrafficSource({ referer: 'https://gemini.google.com/' });
      expect(res1.channel).toBe('ai_agent');
      expect(res1.platform).toBe('gemini');

      const res2 = detectTrafficSource({ userAgent: 'Google-Extended' });
      expect(res2.platform).toBe('gemini');
    });

    it('should detect Perplexity AI', () => {
      const res1 = detectTrafficSource({ referer: 'https://www.perplexity.ai/search' });
      expect(res1.channel).toBe('ai_agent');
      expect(res1.platform).toBe('perplexity');

      const res2 = detectTrafficSource({ userAgent: 'PerplexityBot/1.0' });
      expect(res2.platform).toBe('perplexity');
    });

    it('should detect Microsoft Copilot and DeepSeek', () => {
      const resCopilot = detectTrafficSource({ referer: 'https://copilot.microsoft.com/' });
      expect(resCopilot.platform).toBe('copilot');

      const resDeepseek = detectTrafficSource({ referer: 'https://chat.deepseek.com/' });
      expect(resDeepseek.platform).toBe('deepseek');
    });

    // B. Search Engines
    it('should detect Google organic search and extract query param', () => {
      const res = detectTrafficSource({ referer: 'https://www.google.com.vn/search?q=tiem+chup+anh+tred' });
      expect(res.channel).toBe('search_engine');
      expect(res.platform).toBe('google');
      expect(res.isSearch).toBe(true);
      expect(res.details?.searchQueryParam).toBe('tiem chup anh tred');
    });

    it('should detect Bing search', () => {
      const res = detectTrafficSource({ referer: 'https://www.bing.com/search?q=calisthenics' });
      expect(res.channel).toBe('search_engine');
      expect(res.platform).toBe('bing');
      expect(res.isSearch).toBe(true);
    });

    it('should detect Cốc Cốc (Vietnam national browser / search)', () => {
      const res1 = detectTrafficSource({ referer: 'https://coccoc.com/search?query=fastfood' });
      expect(res1.channel).toBe('search_engine');
      expect(res1.platform).toBe('coccoc');

      const res2 = detectTrafficSource({ userAgent: 'Mozilla/5.0 (Windows NT 10.0) CocCoc/115.0' });
      expect(res2.channel).toBe('search_engine');
      expect(res2.platform).toBe('coccoc');
    });

    // C. Social Networks (Vietnam Domestic & Global)
    it('should detect Zalo from referer and user-agent', () => {
      const res1 = detectTrafficSource({ referer: 'https://chat.zalo.me/' });
      expect(res1.channel).toBe('social_network');
      expect(res1.platform).toBe('zalo');
      expect(isSocialTraffic(res1)).toBe(true);

      const res2 = detectTrafficSource({ userAgent: 'Mozilla/5.0 (iPhone) ZaloTheme/1.0 ZaloMobile' });
      expect(res2.platform).toBe('zalo');
    });

    it('should detect TikTok from referer and in-app webview UA', () => {
      const res1 = detectTrafficSource({ referer: 'https://www.tiktok.com/@creator' });
      expect(res1.channel).toBe('social_network');
      expect(res1.platform).toBe('tiktok');

      const res2 = detectTrafficSource({ userAgent: 'Mozilla/5.0 ByteLocale/vi_VN musical_ly_28.0.0' });
      expect(res2.platform).toBe('tiktok');
    });

    it('should detect Facebook & Instagram in-app browser', () => {
      const resFb = detectTrafficSource({ referer: 'https://l.facebook.com/l.php?u=...' });
      expect(resFb.channel).toBe('social_network');
      expect(resFb.platform).toBe('facebook');

      const resFbUa = detectTrafficSource({ userAgent: 'Mozilla/5.0 [FBAN/FBIOS;FBAV/400.0.0.0]' });
      expect(resFbUa.platform).toBe('facebook');

      const resIg = detectTrafficSource({ referer: 'https://l.instagram.com/' });
      expect(resIg.platform).toBe('instagram');
    });

    it('should detect Telegram bot & messenger links', () => {
      const res1 = detectTrafficSource({ referer: 'https://t.me/kido_channel' });
      expect(res1.channel).toBe('social_network');
      expect(res1.platform).toBe('telegram');

      const res2 = detectTrafficSource({ userAgent: 'TelegramBot (like TwitterBot)' });
      expect(res2.platform).toBe('telegram');
    });

    // D. Direct and Internal
    it('should detect Direct traffic when no referer provided', () => {
      const res = detectTrafficSource({});
      expect(res.channel).toBe('direct');
      expect(res.platform).toBe('direct');
    });

    it('should recognize Internal traffic when referer matches internalDomains', () => {
      const res = detectTrafficSource({
        referer: 'https://portfolio.khanhdp.com/apps/fastfood',
        internalDomains: ['khanhdp.com', 'example.com'],
      });
      expect(res.channel).toBe('internal');
      expect(res.platform).toBe('portfolio.khanhdp.com');
    });
  });

  describe('3. Zero-State Cookie Bitmask Link Rotator', () => {
    const candidateLinks = [
      'https://tred.vn/photobooth-offer-a',
      'https://tred.vn/photobooth-offer-b',
      'https://tred.vn/photobooth-offer-c',
    ];

    it('should rotate sequentially and advance bitmask across 3 visits', () => {
      // Visit 1: initial bitmask = 0
      const visit1 = selectUnvisitedLinkBitmask(candidateLinks, 0);
      expect(visit1.selectedIndex).toBe(0);
      expect(visit1.selectedItem).toBe(candidateLinks[0]);
      expect(visit1.currentBitmask).toBe(0);
      expect(visit1.nextBitmask).toBe(1); // bit 0 set (1)
      expect(visit1.isCycleCompleted).toBe(false);
      expect(visit1.visitedCount).toBe(1);
      expect(visit1.unvisitedIndices).toEqual([1, 2]);

      // Visit 2: bitmask passed back from cookie is 1
      const visit2 = selectUnvisitedLinkBitmask(candidateLinks, visit1.nextBitmask);
      expect(visit2.selectedIndex).toBe(1);
      expect(visit2.selectedItem).toBe(candidateLinks[1]);
      expect(visit2.currentBitmask).toBe(1);
      expect(visit2.nextBitmask).toBe(3); // bits 0 and 1 set (1 | 2 = 3)
      expect(visit2.isCycleCompleted).toBe(false);
      expect(visit2.visitedCount).toBe(2);
      expect(visit2.unvisitedIndices).toEqual([2]);

      // Visit 3: bitmask passed back is 3
      const visit3 = selectUnvisitedLinkBitmask(candidateLinks, visit2.nextBitmask);
      expect(visit3.selectedIndex).toBe(2);
      expect(visit3.selectedItem).toBe(candidateLinks[2]);
      expect(visit3.currentBitmask).toBe(3);
      expect(visit3.nextBitmask).toBe(7); // bits 0, 1, 2 set (1 | 2 | 4 = 7)
      expect(visit3.isCycleCompleted).toBe(true); // Full cycle completed!
      expect(visit3.visitedCount).toBe(3);
      expect(visit3.unvisitedIndices).toEqual([]);

      // Visit 4: bitmask is 7 (all visited). Should automatically reset to 0 and start new cycle!
      const visit4 = selectUnvisitedLinkBitmask(candidateLinks, visit3.nextBitmask);
      expect(visit4.selectedIndex).toBe(0);
      expect(visit4.selectedItem).toBe(candidateLinks[0]);
      expect(visit4.currentBitmask).toBe(0);
      expect(visit4.nextBitmask).toBe(1);
      expect(visit4.isCycleCompleted).toBe(false);
    });

    it('should support string cookie input and parse safely', () => {
      const res = selectUnvisitedLinkBitmask(candidateLinks, '1');
      expect(res.selectedIndex).toBe(1);
      expect(res.nextBitmask).toBe(3);

      const resInvalid = selectUnvisitedLinkBitmask(candidateLinks, 'invalid_text');
      expect(resInvalid.selectedIndex).toBe(0);
      expect(resInvalid.nextBitmask).toBe(1);
    });

    it('should support random mode picking from remaining unvisited items', () => {
      const res = selectUnvisitedLinkBitmask(candidateLinks, 1, { mode: 'random' });
      expect([1, 2].includes(res.selectedIndex)).toBe(true);
      expect(res.currentBitmask).toBe(1);
    });

    it('should throw error for empty candidate links', () => {
      expect(() => selectUnvisitedLinkBitmask([])).toThrow(/Items array must not be empty/);
    });

    it('should test bitmask utility functions', () => {
      expect(parseBitmask(null)).toBe(0);
      expect(parseBitmask(-5)).toBe(0);
      expect(parseBitmask(12)).toBe(12);
      expect(serializeBitmask(5)).toBe('5');

      expect(isBitVisited(5, 0)).toBe(true); // 5 is 101 in binary -> bit 0 is 1
      expect(isBitVisited(5, 1)).toBe(false); // bit 1 is 0
      expect(isBitVisited(5, 2)).toBe(true); // bit 2 is 1

      expect(markBitVisited(1, 1)).toBe(3);
      expect(getVisitedIndices(3, 4)).toEqual([0, 1]);
      expect(getUnvisitedIndices(3, 4)).toEqual([2, 3]);
      expect(isAllVisited(7, 3)).toBe(true);
      expect(isAllVisited(6, 3)).toBe(false);

      const cookieStr = createBitmaskCookieString('ab_rot', 3, { maxAgeSeconds: 3600, secure: true });
      expect(cookieStr.includes('ab_rot=3')).toBe(true);
      expect(cookieStr.includes('Max-Age=3600')).toBe(true);
      expect(cookieStr.includes('Secure')).toBe(true);
    });
  });

  describe('4. Dynamic UTM Parameter Resolution & Injection', () => {
    it('should resolve and normalize UTM parameters from URL', () => {
      const url = 'https://tred.vn/booking?utm_source=FACEBOOK&utm_medium=PAID_AD&utm_campaign=Summer_2026';
      const utm = resolveUtmParams(url);
      expect(utm.utm_source).toBe('facebook');
      expect(utm.utm_medium).toBe('paid_ad');
      expect(utm.utm_campaign).toBe('Summer_2026');
    });

    it('should apply defaults and overrides in resolveUtmParams', () => {
      const utm = resolveUtmParams('https://tred.vn/', {
        defaults: { utm_source: 'direct', utm_medium: 'none' },
        override: { utm_campaign: 'promo_q4' },
      });
      expect(utm.utm_source).toBe('direct');
      expect(utm.utm_medium).toBe('none');
      expect(utm.utm_campaign).toBe('promo_q4');
    });

    it('should inject UTM parameters into target URL properly', () => {
      const target = 'https://app.khanhdp.com/schedule#pricing';
      const enriched = injectUtmParams(target, {
        utm_source: 'tiktok',
        utm_medium: 'social',
        utm_campaign: 'summer_challenge',
      });
      expect(enriched.includes('utm_source=tiktok')).toBe(true);
      expect(enriched.includes('utm_medium=social')).toBe(true);
      expect(enriched.includes('utm_campaign=summer_challenge')).toBe(true);
      expect(enriched.includes('#pricing')).toBe(true);
    });

    it('should strip invasive ad click tracking parameters', () => {
      const dirtyUrl = 'https://tred.vn/?fbclid=IwAR123xyz&gclid=CjwKCAjw&utm_source=fb&utm_medium=cpc&ttclid=tt123';
      const cleanUrl = stripTrackingParameters(dirtyUrl);
      expect(cleanUrl.includes('fbclid')).toBe(false);
      expect(cleanUrl.includes('gclid')).toBe(false);
      expect(cleanUrl.includes('ttclid')).toBe(false);
      expect(cleanUrl.includes('utm_source=fb')).toBe(true);
      expect(cleanUrl.includes('utm_medium=cpc')).toBe(true);
    });

    it('should build dynamic UTM parameters based on TrafficSourceInfo', () => {
      const aiSource = detectTrafficSource({ referer: 'https://chatgpt.com/' });
      const aiUtm = buildDynamicUtm(aiSource, { campaign: 'ai_referral_drive' });
      expect(aiUtm.utm_source).toBe('chatgpt');
      expect(aiUtm.utm_medium).toBe('ai_referral');
      expect(aiUtm.utm_campaign).toBe('ai_referral_drive');

      const socialSource = detectTrafficSource({ referer: 'https://zalo.me/' });
      const socialUtm = buildDynamicUtm(socialSource);
      expect(socialUtm.utm_source).toBe('zalo');
      expect(socialUtm.utm_medium).toBe('social');
    });
  });

  describe('5. Best-Effort OTLP Web Vitals Proxy Forwarder', () => {
    it('should parse OTEL_EXPORTER_OTLP_HEADERS with equals signs in values', async () => {
      const { parseOtlpHeaders, resolveOtlpEndpoint } = await import('./index');
      const headers = parseOtlpHeaders('x-honeycomb-team=abc=123, x-dataset = web-vitals ');
      expect(headers['x-honeycomb-team']).toBe('abc=123');
      expect(headers['x-dataset']).toBe('web-vitals');
      expect(resolveOtlpEndpoint('https://otel.example.com/', 'metrics')).toBe('https://otel.example.com/v1/metrics');
      expect(resolveOtlpEndpoint('https://otel.example.com', null)).toBe('https://otel.example.com/v1/traces');
    });

    it('should safely skip in development or when endpoint is missing and swallow collector errors', async () => {
      const { forwardOtlpTelemetry } = await import('./index');

      const devRes = await forwardOtlpTelemetry({
        body: '{}',
        isDevelopment: true,
        endpoint: 'https://otel.example.com',
      });
      expect(devRes.clientAckOk).toBe(true);
      expect(devRes.status).toBe('skipped_dev');

      const noEpRes = await forwardOtlpTelemetry({
        body: '{}',
        endpoint: '   ',
      });
      expect(noEpRes.clientAckOk).toBe(true);
      expect(noEpRes.status).toBe('skipped_no_endpoint');

      const networkErrRes = await forwardOtlpTelemetry({
        body: '{}',
        endpoint: 'https://otel.example.com',
        fetchImpl: async () => {
          throw new Error('ECONNREFUSED');
        },
      });
      expect(networkErrRes.clientAckOk).toBe(true);
      expect(networkErrRes.forwarded).toBe(false);
      expect(networkErrRes.status).toBe('network_timeout_or_error');
    });
  });
});

