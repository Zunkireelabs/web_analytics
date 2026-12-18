import { feedsForTenant } from './trend-feeds.js';
import { normalizeProfile } from '../../lib/business-profile.js';

// News feeds for a project that has a verified business profile. The choice is made from what the company SELLS, not from the words
// its customers' industry happens to share with a feed category:
//   - the company's OWN industry picks the primary feeds (software -> technology news; marketing services -> marketing news);
//   - the industries of its CUSTOMERS, its subjects and its products add at most a couple of feeds per category, as a secondary lens.
// A salon-booking software company therefore leads with technology news and only adds a little salon trade news, instead of leading with
// gym and fitness news because "salon" and "booking" appear in the wellness category's word list.
//
// The shared 5-key catalog (trend-feeds.js) is left exactly as it is: it also defines the industry vocabulary other code classifies
// against, so adding a key there would change how existing projects are classified. Extra groups live here and apply only to profiles.

const EXTRA_GROUPS = [
  {
    key: 'marketing',
    match: (s) => /\b(marketing (agency|agencies|services)|marketing and advertising|advertis\w*|demand generation|go-to-market|sales enablement|public relations|creative agency|media agency)\b/i.test(s),
    feeds: [
      { id: 'marketingweek', name: 'Marketing Week', url: 'https://www.marketingweek.com/feed/' },
      { id: 'martech', name: 'MarTech', url: 'https://martech.org/feed/' },
      { id: 'marketingdive', name: 'Marketing Dive', url: 'https://www.marketingdive.com/feeds/news/' },
    ],
  },
];

// Local news for the markets the company says it serves. The shared catalog is mostly American, which is how a UK removals firm got US-framed posts.
// Every URL returned dated items through fetchFeed on 2026-12-16. `categories` limits a feed to companies whose catalog match includes one of them; absent = any.
const MARKET_GROUPS = [
  {
    key: 'uk',
    match: /\b(uk|u\.k\.|united kingdom|britain|british|england|scotland|wales|london|northampton)\b/i,
    feeds: [
      { id: 'propertyindustryeye', name: 'Property Industry Eye', url: 'https://propertyindustryeye.com/feed/', categories: ['real-estate'] },
      { id: 'propertywire', name: 'PropertyWire', url: 'https://www.propertywire.com/feed/', categories: ['real-estate'] },
      { id: 'smallbusiness-uk', name: 'Small Business UK', url: 'https://www.smallbusiness.co.uk/feed/' },
    ],
  },
  {
    key: 'nepal',
    match: /\b(nepal|nepali|nepalese|kathmandu|lalitpur)\b/i,
    feeds: [
      { id: 'ictframe', name: 'ICT Frame', url: 'https://ictframe.com/feed/', categories: ['technology'] },
      { id: 'onlinekhabar-en', name: 'Onlinekhabar English', url: 'https://english.onlinekhabar.com/feed' },
      { id: 'ratopati-en', name: 'Ratopati English', url: 'https://english.ratopati.com/feed' },
      { id: 'nepalitimes', name: 'Nepali Times', url: 'https://www.nepalitimes.com/feed' },
    ],
  },
  {
    key: 'india',
    match: /\b(india|indian|bangalore|bengaluru|mumbai|delhi)\b/i,
    feeds: [
      { id: 'afaqs', name: 'afaqs!', url: 'https://www.afaqs.com/rss' },
      { id: 'inc42', name: 'Inc42', url: 'https://inc42.com/feed/' },
      { id: 'yourstory', name: 'YourStory', url: 'https://yourstory.com/feed' },
      { id: 'livemint', name: 'Mint Companies', url: 'https://www.livemint.com/rss/companies' },
    ],
  },
];
const US_ONLY_FEEDS = new Set(['housingwire', 'realtor-news', 'rismedia']);
const US_RE = /\b(us|u\.s\.a?|usa|united states|america|north america|global|worldwide|international)\b/i;

const MAX = 12;

/** Catalog feeds adjusted for the markets on the profile: local news added, American housing feeds dropped for a company that does not serve the US. No markets: unchanged. */
export function withMarketFeeds(catalog, profile) {
  const markets = (normalizeProfile(profile || {}).fields.geographicMarkets.value || []).join(' | ');
  const categories = new Set(catalog.map((x) => x.category));
  const local = MARKET_GROUPS.filter((g) => g.match.test(markets)).flatMap((g) => g.feeds
    .filter((x) => !x.categories || x.categories.some((c) => categories.has(c)))
    .map(({ categories: _c, ...x }) => ({ ...x, category: g.key })));
  if (!local.length) return catalog;
  const kept = US_RE.test(markets) ? catalog : catalog.filter((x) => !US_ONLY_FEEDS.has(x.id));
  return [...kept.slice(0, MAX - local.length), ...local];
}

const SECONDARY_PER_GROUP = 2;

export function feedsForProfile(profile) {
  const f = normalizeProfile(profile).fields;
  const own = f.ownIndustry.value?.label || '';
  if (!own) return [];
  const customerIndustries = f.targetCustomerIndustries.value || [];
  const topics = [...(f.coreTopics.value || []), ...customerIndustries];

  // The shared catalog, driven by the company's own industry and (as a secondary lens only) its subjects and customers.
  const catalog = feedsForTenant({ industries: [own], topics });

  // Extra groups: primary when the company's own industry or offering says so, secondary when only its subjects/customers do.
  const ownText = [own, f.subIndustry.value, ...(f.productsServices.value || []).map((x) => x.name)].filter(Boolean).join(' | ');
  const topicText = topics.join(' | ');
  const primaryExtra = []; const secondaryExtra = [];
  for (const g of EXTRA_GROUPS) {
    if (g.match(ownText)) primaryExtra.push(...g.feeds.map((x) => ({ ...x, category: g.key })));
    else if (g.match(topicText)) secondaryExtra.push(...g.feeds.slice(0, SECONDARY_PER_GROUP).map((x) => ({ ...x, category: g.key })));
  }

  // A secondary lens never leads: it follows the primary feeds from the company's own industry, and local market news follows those.
  const seen = new Set();
  return [...primaryExtra, ...withMarketFeeds(catalog, profile), ...secondaryExtra].filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true))).slice(0, MAX);
}
