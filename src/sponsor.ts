import type { SponsorProvider, SponsoredContent } from './contracts.js';

/** Environment-backed sponsor used until a real advertiser service is connected. */
export class StaticSponsorProvider implements SponsorProvider {
  constructor(private readonly text: string, private readonly url: string) {}

  async next(): Promise<SponsoredContent | null> {
    const text = this.text.trim();
    if (!text) return null;
    const url = this.url.trim();
    if (url && !/^https:\/\//i.test(url)) throw new Error('ANU_AD_URL_MUST_USE_HTTPS');
    return { text: text.slice(0, 1000), ...(url ? { url } : {}) };
  }
}
