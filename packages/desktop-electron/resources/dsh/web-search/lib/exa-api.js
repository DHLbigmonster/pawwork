// Adapted from @deepseek-ai/dsh-web-search-exa (DeepSeek Harness, MIT).
// Copyright (c) 2026 DeepSeek. See THIRD_PARTY_NOTICES.md for the MIT license.
// Upstream stopped publishing this provider after 0.2.2-rc.1. Keep PawWork's
// optional keyed Exa path without pulling a second, older Harness into the app.
import { WebError } from '@deepseek-ai/dsh-web';

function aborted(error) {
  return error instanceof DOMException && error.name === 'AbortError';
}

export class ExaSearchProvider {
  id = 'exa';

  constructor(options) {
    this.options = options;
  }

  async search(request, signal) {
    let response;
    try {
      response = await fetch(`${this.options.baseURL}/search`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': 'PawWork/2026.10.1',
        },
        body: JSON.stringify({
          query: request.query,
          type: this.options.searchType,
          contents: { highlights: { highlightsPerUrl: this.options.highlightsPerResult } },
          ...(request.maxResults !== undefined ? { numResults: request.maxResults } : {}),
        }),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (cause) {
      if (aborted(cause)) throw new WebError('Exa search aborted', 'WEB_ABORTED', { cause });
      throw new WebError('Exa search request failed', 'WEB_PROVIDER_ERROR', { cause });
    }
    if (!response.ok) throw new WebError(`Exa API error (HTTP ${response.status})`, 'WEB_PROVIDER_ERROR');
    try {
      const body = await response.json();
      return {
        sources: (body.results ?? []).flatMap((result) => {
          const snippet = result.highlights?.find((text) => text.trim().length > 0);
          if (snippet === undefined) return [];
          return [{
            url: result.url,
            ...(result.title ? { title: result.title } : {}),
            snippet,
            ...(result.publishedDate ? { publishedAt: result.publishedDate } : {}),
          }];
        }),
        truncated: false,
      };
    } catch (cause) {
      if (aborted(cause)) throw new WebError('Exa search aborted', 'WEB_ABORTED', { cause });
      throw new WebError('Exa returned an unprocessable response body', 'WEB_PROVIDER_ERROR', { cause });
    }
  }
}
