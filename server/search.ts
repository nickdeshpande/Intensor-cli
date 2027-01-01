import { safeFetch } from './ssrf.ts';
import type { ProviderCredentials } from './modelCatalog.ts';

export interface SearchCitation {
  index: number;
  title: string;
  url: string;
  snippet: string;
  source: string;
}

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export async function runWebSearch(
  query: string,
  creds: ProviderCredentials,
  maxResults = 6
): Promise<SearchCitation[]> {
  const q = query.trim();
  if (!q) return [];

  // 1. Tavily (when configured)
  if (creds.tavilyApiKey) {
    try {
      const res = await safeFetch('https://api.tavily.com/search', {
        method: 'POST',
        allowLocal: false,
        timeoutMs: 10000,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: creds.tavilyApiKey, query: q, max_results: maxResults }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          results?: Array<{ title?: string; url?: string; content?: string }>;
        };
        const out = (json.results ?? []).slice(0, maxResults).map((r, idx) => ({
          index: idx + 1,
          title: r.title || r.url || 'Result',
          url: r.url || '',
          snippet: (r.content || '').slice(0, 300),
          source: 'tavily',
        }));
        if (out.length) return out;
      }
    } catch {
      // fall through to next configured engine
    }
  }

  // 2. Brave Search (when configured)
  if (creds.braveApiKey) {
    try {
      const res = await safeFetch(
        `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${maxResults}`,
        {
          method: 'GET',
          allowLocal: false,
          timeoutMs: 10000,
          headers: { 'X-Subscription-Token': creds.braveApiKey, Accept: 'application/json' },
        }
      );
      if (res.ok) {
        const json = (await res.json()) as {
          web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
        };
        const out = (json.web?.results ?? []).slice(0, maxResults).map((r, idx) => ({
          index: idx + 1,
          title: r.title || r.url || 'Result',
          url: r.url || '',
          snippet: (r.description || '').slice(0, 300),
          source: 'brave',
        }));
        if (out.length) return out;
      }
    } catch {
      // fall through
    }
  }

  // 3. Google Custom Search (when configured)
  if (creds.googleSearchKey && creds.googleSearchCx) {
    try {
      const url = `https://www.googleapis.com/customsearch/v1?key=${encodeURIComponent(creds.googleSearchKey)}&cx=${encodeURIComponent(creds.googleSearchCx)}&q=${encodeURIComponent(q)}&num=${Math.min(maxResults, 10)}`;
      const res = await safeFetch(url, { method: 'GET', allowLocal: false, timeoutMs: 10000 });
      if (res.ok) {
        const json = (await res.json()) as {
          items?: Array<{ title?: string; link?: string; snippet?: string }>;
        };
        const out = (json.items ?? []).slice(0, maxResults).map((r, idx) => ({
          index: idx + 1,
          title: r.title || r.link || 'Result',
          url: r.link || '',
          snippet: (r.snippet || '').slice(0, 300),
          source: 'google',
        }));
        if (out.length) return out;
      }
    } catch {
      // fall through
    }
  }

  // 4. Bing Web Search (when configured)
  if (creds.bingApiKey) {
    try {
      const res = await safeFetch(
        `https://api.bing.microsoft.com/v7.0/search?q=${encodeURIComponent(q)}&count=${maxResults}`,
        {
          method: 'GET',
          allowLocal: false,
          timeoutMs: 10000,
          headers: { 'Ocp-Apim-Subscription-Key': creds.bingApiKey },
        }
      );
      if (res.ok) {
        const json = (await res.json()) as {
          webPages?: { value?: Array<{ name?: string; url?: string; snippet?: string }> };
        };
        const out = (json.webPages?.value ?? []).slice(0, maxResults).map((r, idx) => ({
          index: idx + 1,
          title: r.name || r.url || 'Result',
          url: r.url || '',
          snippet: (r.snippet || '').slice(0, 300),
          source: 'bing',
        }));
        if (out.length) return out;
      }
    } catch {
      // fall through
    }
  }

  // 5. SearXNG (when configured, honors explicit allowLocal opt-in)
  if (creds.searxngUrl) {
    try {
      const base = creds.searxngUrl.trim().replace(/\/+$/, '');
      const res = await safeFetch(`${base}/search?q=${encodeURIComponent(q)}&format=json`, {
        method: 'GET',
        allowLocal: Boolean(creds.searxngAllowLocal),
        timeoutMs: 10000,
      });
      if (res.ok) {
        const json = (await res.json()) as {
          results?: Array<{ title?: string; url?: string; content?: string }>;
        };
        const out = (json.results ?? []).slice(0, maxResults).map((r, idx) => ({
          index: idx + 1,
          title: r.title || r.url || 'Result',
          url: r.url || '',
          snippet: (r.content || '').slice(0, 300),
          source: 'searxng',
        }));
        if (out.length) return out;
      }
    } catch {
      // fall through
    }
  }

  // 6. DuckDuckGo HTML fallback with Chrome User-Agent
  try {
    const res = await safeFetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, {
      method: 'GET',
      allowLocal: false,
      timeoutMs: 10000,
      headers: {
        'User-Agent': CHROME_UA,
        Accept: 'text/html,application/xhtml+xml',
      },
    });
    if (res.ok) {
      const html = await res.text();
      const results: SearchCitation[] = [];
      const linkRegex = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      const snippetRegex = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
      const snippets: string[] = [];
      let sm: RegExpExecArray | null;
      while ((sm = snippetRegex.exec(html)) !== null) {
        snippets.push(stripTags(sm[1]));
      }
      let lm: RegExpExecArray | null;
      let idx = 0;
      while ((lm = linkRegex.exec(html)) !== null && results.length < maxResults) {
        let href = lm[1].replace(/&amp;/g, '&');
        if (href.includes('uddg=')) {
          try {
            const parsed = new URL(href.startsWith('http') ? href : `https://duckduckgo.com${href}`);
            const target = parsed.searchParams.get('uddg');
            if (target) href = target;
          } catch {
            // keep original href
          }
        }
        const title = stripTags(lm[2]);
        if (title && /^https?:\/\//i.test(href)) {
          results.push({
            index: results.length + 1,
            title,
            url: href,
            snippet: snippets[idx] || '',
            source: 'duckduckgo',
          });
        }
        idx++;
      }
      return results;
    }
  } catch {
    // return empty gracefully
  }

  return [];
}

export async function extractUrlText(url: string, allowLocal = false): Promise<{
  url: string;
  title: string;
  text: string;
}> {
  const res = await safeFetch(url, {
    method: 'GET',
    allowLocal,
    timeoutMs: 12000,
    headers: { 'User-Agent': CHROME_UA, Accept: 'text/html,text/plain,application/json' },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching URL`);
  }
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const raw = await res.text();
  if (contentType.includes('application/json') || contentType.includes('text/plain')) {
    return { url, title: url, text: raw.slice(0, 14000) };
  }
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
  const title = titleMatch ? stripTags(titleMatch[1]) : url;
  const cleaned = stripTags(raw).slice(0, 14000);
  return { url, title, text: cleaned };
}
