import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  renderCompliancePageBody, renderLandingPageBody, renderBlogOutlineBody,
  renderDirectAnswerBody, renderTranslationBody,
  renderDirectAnswerBodyTsx, renderTranslationBodyTsx, renderBlogOutlineBodyTsx, absoluteCanonical,
} from './newpage-render.js';
import { DESIGN_PROFILE_VERSION } from '../../design-agent/lib/design-profile.js';

describe('renderCompliancePageBody', () => {
  const content = {
    headline: 'Privacy Policy',
    metaTitle: 'Privacy Policy — Zunkiree Labs',
    metaDescription: 'How we handle data.',
    disclaimer: 'This is a draft template, not legal advice.',
    sections: [
      { heading: 'Introduction', body: 'We respect your privacy.' },
      { heading: 'Data We Collect', body: 'Only what is listed here.' },
    ],
  };

  test('with no contentWrapper configured for the site, ships plain markdown unchanged (safe default for a new/unconfigured tenant)', () => {
    const body = renderCompliancePageBody(content, {}, { url_file_map: {} });
    assert.doesNotMatch(body, /<div/);
    assert.match(body, /# Privacy Policy/);
  });

  test('with no site argument at all, still ships plain markdown unchanged', () => {
    const body = renderCompliancePageBody(content, {});
    assert.doesNotMatch(body, /<div/);
    assert.match(body, /# Privacy Policy/);
  });

  test('with a site-specific contentWrapper componentTemplate configured, wraps the body in that real, per-tenant markup', () => {
    const site = {
      url_file_map: {
        siteRoot: {
          componentTemplates: {
            contentWrapper: { wrapper: '<div class="prose prose-lg prose-gray">\n{{BODY}}\n</div>' },
          },
        },
      },
    };
    const body = renderCompliancePageBody(content, {}, site);
    assert.match(body, /<div class="prose prose-lg prose-gray">/);
    assert.match(body, /<\/div>\n$/);
  });

  test('keeps a blank line right after the opening wrapper tag and right before the closing tag', () => {
    const site = {
      url_file_map: {
        siteRoot: { componentTemplates: { contentWrapper: { wrapper: '<div class="prose">\n{{BODY}}\n</div>' } } },
      },
    };
    const body = renderCompliancePageBody(content, {}, site);
    const openIdx = body.indexOf('<div class="prose">');
    const openLineEnd = body.indexOf('\n', openIdx);
    assert.equal(body.slice(openLineEnd, openLineEnd + 2), '\n\n');

    const closeIdx = body.indexOf('</div>');
    assert.equal(body.slice(closeIdx - 2, closeIdx), '\n\n');
  });

  // 2026-09-09: a captured contentWrapper can carry an incidental fixed
  // height (site 8862's real capture had `h-[70px]` on every componentTemplate,
  // this one included) — catastrophic here since this wraps a WHOLE page
  // body, not one section.
  test('a fixed height on the captured contentWrapper is stripped — a whole page body is never 70px tall', () => {
    const site = {
      url_file_map: {
        siteRoot: { componentTemplates: { contentWrapper: { wrapper: '<div class="max-w-7xl mx-auto h-[70px]">\n{{BODY}}\n</div>' } } },
      },
    };
    const body = renderCompliancePageBody(content, {}, site);
    assert.doesNotMatch(body, /h-\[70px\]/);
    assert.match(body, /max-w-7xl mx-auto/);
  });

  test('a contentWrapper template missing the {{BODY}} placeholder is ignored, not applied broken', () => {
    const site = {
      url_file_map: {
        siteRoot: { componentTemplates: { contentWrapper: { wrapper: '<div class="prose"></div>' } } },
      },
    };
    const body = renderCompliancePageBody(content, {}, site);
    assert.doesNotMatch(body, /<div/);
  });

  test('still contains the real markdown headings/sections/disclaimer regardless of wrapper', () => {
    const body = renderCompliancePageBody(content, {});
    assert.match(body, /# Privacy Policy/);
    assert.match(body, /> \*\*This is a draft template, not legal advice\.\*\*/);
    assert.match(body, /## Introduction/);
    assert.match(body, /## Data We Collect/);
  });

  test('preserves an existing layout/permalink ahead of the body', () => {
    const body = renderCompliancePageBody(content, { layout: 'base.njk', permalink: '/privacy/' });
    assert.match(body, /layout: "base\.njk"/);
    assert.match(body, /permalink: "\/privacy\/"/);
  });
});

// The compliance trio was wrapped in the site's own prose markup; the other
// four net-new page types were not, so landing pages, blog posts,
// direct-answer pages and translations shipped bare <h1>/<h2>/<p> into real
// PRs — the same unstyled-body failure already confirmed live on
// zunkireelabs-web's /terms/, /privacy/ and /cookies/ before contentWrapper
// was captured for it.
describe('site prose wrapper across every net-new page type', () => {
  const siteWithWrapper = {
    url_file_map: {
      siteRoot: { componentTemplates: { contentWrapper: { wrapper: '<article class="prose prose-lg">\n{{BODY}}\n</article>' } } },
    },
  };
  const bare = { url_file_map: {} };

  const cases = [
    ['renderLandingPageBody', renderLandingPageBody, { headline: 'Plumbers in Leeds', subheadline: 'Fast callouts.', sections: [{ heading: 'Why us', body: 'We show up.' }], cta: 'Book now' }, /# Plumbers in Leeds/],
    ['renderBlogOutlineBody', renderBlogOutlineBody, { title: 'Boiler care', sections: [{ heading: 'Bleeding radiators', body: 'Turn the valve.' }] }, /## Bleeding radiators/],
    ['renderDirectAnswerBody', renderDirectAnswerBody, { heading: 'How long does a boiler last?', directAnswer: 'Typically 10-15 years.' }, /# How long does a boiler last\?/],
    ['renderTranslationBody', renderTranslationBody, { translatedTitle: 'Servicios', translatedContent: '# Servicios\n\nOfrecemos fontanería.' }, /# Servicios/],
  ];

  for (const [name, render, content, bodyPattern] of cases) {
    test(`${name} wraps its body in the site's real prose markup when one is configured`, () => {
      const out = render(content, siteWithWrapper);
      assert.match(out, /<article class="prose prose-lg">/);
      assert.match(out, /<\/article>/);
      assert.match(out, bodyPattern, 'the real content survives the wrapping');
    });

    test(`${name} ships plain markdown when the site has no contentWrapper yet`, () => {
      const out = render(content, bare);
      assert.doesNotMatch(out, /<article/);
      assert.match(out, bodyPattern);
    });
  }

  test('front matter stays outside the wrapper — wrapping it would break the page', () => {
    const out = renderLandingPageBody({ headline: 'Leeds', metaTitle: 'Leeds' }, siteWithWrapper);
    const frontMatterEnd = out.indexOf('---', 3);
    assert.ok(out.indexOf('<article') > frontMatterEnd, 'wrapper opens after the closing front-matter fence');
  });
});

// The permalink is how a new page reaches a BUILD-TIME generated sitemap.
// zunkireelabs-web has no sitemap.xml in the repo at all — src/sitemap.njk
// (permalink: /sitemap.xml) iterates collections.all, so every page Eleventy
// builds is listed automatically. What decides whether it's listed at the
// RIGHT url is the page's own permalink.
describe('permalink front matter on net-new pages', () => {
  const site = { url_file_map: {} };

  test('every net-new renderer emits the resolved permalink', () => {
    assert.match(renderLandingPageBody({ headline: 'Leeds' }, site, { permalink: '/services/leeds/' }), /^permalink: "\/services\/leeds\/"$/m);
    assert.match(renderBlogOutlineBody({ title: 'Boilers' }, site, { permalink: '/blog/boilers/' }), /^permalink: "\/blog\/boilers\/"$/m);
    assert.match(renderDirectAnswerBody({ heading: 'How long?' }, site, { permalink: '/answers/how-long/' }), /^permalink: "\/answers\/how-long\/"$/m);
    assert.match(renderTranslationBody({ translatedTitle: 'Servicios' }, site, { permalink: '/es/servicios/' }), /^permalink: "\/es\/servicios\/"$/m);
  });

  test('writes a front-matter category only when the draft carries one (trend insight posts)', () => {
    const withCat = renderBlogOutlineBody({ title: 'Superintelligence', category: 'Insights', sections: [] }, site, {});
    assert.match(withCat, /^category: "Insights"$/m);
    const without = renderBlogOutlineBody({ title: 'Boilers', sections: [] }, site, {});
    assert.doesNotMatch(without, /^category:/m);
  });

  test('no permalink resolved -> the key is omitted entirely, not written empty', () => {
    for (const [render, content] of [
      [renderLandingPageBody, { headline: 'Leeds' }],
      [renderBlogOutlineBody, { title: 'Boilers' }],
      [renderDirectAnswerBody, { heading: 'How long?' }],
      [renderTranslationBody, { translatedTitle: 'Servicios' }],
    ]) {
      assert.doesNotMatch(render(content, site), /permalink/, 'today\'s behavior is preserved exactly when urlPattern is unconfigured');
      assert.doesNotMatch(render(content, site, {}), /permalink/);
    }
  });

  test('an existing compliance page keeps its OWN permalink — overwriting must never move a live URL', () => {
    const body = renderCompliancePageBody(
      { headline: 'Privacy Policy' },
      { layout: 'base.njk', permalink: '/privacy/' },
      site,
      { permalink: '/pages/privacy-policy/' },
    );
    assert.match(body, /^permalink: "\/privacy\/"$/m);
    assert.doesNotMatch(body, /pages\/privacy-policy/);
  });

  test('a brand-new compliance page takes the resolved permalink', () => {
    const body = renderCompliancePageBody({ headline: 'Cookie Policy' }, {}, site, { permalink: '/cookies/' });
    assert.match(body, /^permalink: "\/cookies\/"$/m);
  });
});

// Regression for the zunkireelabs incident: a brand-new/near-empty blog
// directory has no siblings for newcontent-contract.js to sample, so
// renderBlogOutlineBody's own hardcoded defaults are what actually ships.
// They must match FIELD_ALIASES' own first/most-likely name for each field
// (newcontent-contract.js) — 'image'/'image_alt'/'image_credit' are real
// blog templates use, but they are lower-priority aliases in that same list,
// not the canonical default a no-evidence case should guess first.
describe('blog featured-image front matter defaults with no sibling evidence', () => {
  const site = { url_file_map: {} };

  test('with no fieldNames (no siblings sampled), the canonical featuredImage/featuredImageAlt/featuredImageCredit keys are used', () => {
    const body = renderBlogOutlineBody(
      { title: 'Boilers', featuredImage: { url: 'https://images.pexels.com/photo.jpg', alt: 'A boiler', photographer: 'Jane Doe' } },
      site,
    );
    assert.match(body, /^featuredImage: "https:\/\/images\.pexels\.com\/photo\.jpg"$/m);
    assert.match(body, /^featuredImageAlt: "A boiler"$/m);
    assert.match(body, /^featuredImageCredit: "Photo by Jane Doe on Pexels"$/m);
    assert.doesNotMatch(body, /^image:/m);
  });

  test('fieldNames from real sibling sampling still wins over the default', () => {
    const body = renderBlogOutlineBody(
      { title: 'Boilers', featuredImage: { url: 'https://images.pexels.com/photo.jpg' } },
      site,
      { fieldNames: { featuredImage: 'heroImage' } },
    );
    assert.match(body, /^heroImage: "https:\/\/images\.pexels\.com\/photo\.jpg"$/m);
    assert.doesNotMatch(body, /^featuredImage:/m);
  });
});

// Landing pages and direct-answer pages, unlike blog, have no established
// featured-image convention on this platform — until sibling evidence proves
// otherwise, this renderer must never guess a key and invent an image slot
// the site's own template doesn't have (same "never invent a look" rule
// DEFAULT_EXPAND_TEMPLATE's fallback follows in marker-merge.js).
describe('landing-page/direct-answer featured-image front matter is opt-in, never guessed', () => {
  const site = { url_file_map: {} };
  const featuredImage = { url: 'https://images.pexels.com/photo.jpg', alt: 'A city skyline', photographer: 'Jane Doe' };

  test('renderLandingPageBody omits any image field with no sibling evidence, even when a Pexels image was found', () => {
    const body = renderLandingPageBody({ headline: 'Leeds', featuredImage }, site);
    assert.doesNotMatch(body, /image/i);
  });

  test('renderLandingPageBody writes the image under the directory\'s real sibling-sampled key', () => {
    const body = renderLandingPageBody({ headline: 'Leeds', featuredImage }, site, { fieldNames: { featuredImage: 'heroImage' } });
    assert.match(body, /^heroImage: "https:\/\/images\.pexels\.com\/photo\.jpg"$/m);
    assert.match(body, /^featuredImageAlt: "A city skyline"$/m);
    assert.match(body, /^featuredImageCredit: "Photo by Jane Doe on Pexels"$/m);
  });

  test('renderDirectAnswerBody omits any image field with no sibling evidence', () => {
    const body = renderDirectAnswerBody({ heading: 'How long?', featuredImage }, site);
    assert.doesNotMatch(body, /image/i);
  });

  test('renderDirectAnswerBody writes the image under the directory\'s real sibling-sampled key', () => {
    const body = renderDirectAnswerBody({ heading: 'How long?', featuredImage }, site, { fieldNames: { featuredImage: 'coverImage' } });
    assert.match(body, /^coverImage: "https:\/\/images\.pexels\.com\/photo\.jpg"$/m);
  });

  test('sibling evidence with no actual Pexels result still omits the field — nothing to write', () => {
    const body = renderLandingPageBody({ headline: 'Leeds' }, site, { fieldNames: { featuredImage: 'heroImage' } });
    assert.doesNotMatch(body, /image/i);
  });
});

describe('layout front matter on net-new pages', () => {
  const site = { url_file_map: {} };

  test('every net-new renderer emits the resolved layout', () => {
    assert.match(renderLandingPageBody({ headline: 'Leeds' }, site, { layout: 'base.njk' }), /^layout: "base\.njk"$/m);
    assert.match(renderBlogOutlineBody({ title: 'Boilers' }, site, { layout: 'blog-post.njk' }), /^layout: "blog-post\.njk"$/m);
    assert.match(renderDirectAnswerBody({ heading: 'How?' }, site, { layout: 'base.njk' }), /^layout: "base\.njk"$/m);
    assert.match(renderTranslationBody({ translatedTitle: 'Servicios' }, site, { layout: 'base.njk' }), /^layout: "base\.njk"$/m);
  });

  test('no layout resolved -> key omitted, page still builds exactly as today', () => {
    for (const [render, content] of [
      [renderLandingPageBody, { headline: 'Leeds' }],
      [renderBlogOutlineBody, { title: 'Boilers' }],
      [renderDirectAnswerBody, { heading: 'How?' }],
      [renderTranslationBody, { translatedTitle: 'Servicios' }],
    ]) {
      assert.doesNotMatch(render(content, site), /^layout:/m);
      assert.doesNotMatch(render(content, site, { permalink: '/x/' }), /^layout:/m);
    }
  });

  test('an existing compliance page keeps its OWN layout — overwriting must not restyle it', () => {
    const body = renderCompliancePageBody(
      { headline: 'Privacy Policy' },
      { layout: 'legal.njk', permalink: '/privacy/' },
      site,
      { layout: 'base.njk' },
    );
    assert.match(body, /^layout: "legal\.njk"$/m);
    assert.doesNotMatch(body, /base\.njk/);
  });

  test('a brand-new compliance page takes the resolved layout', () => {
    assert.match(renderCompliancePageBody({ headline: 'Cookies' }, {}, site, { layout: 'base.njk' }), /^layout: "base\.njk"$/m);
  });

  test('layout and permalink coexist, and the body still renders below them', () => {
    const out = renderLandingPageBody({ headline: 'Leeds', sections: [{ heading: 'Why', body: 'Fast.' }] }, site, { permalink: '/leeds/', layout: 'base.njk' });
    assert.match(out, /^layout: "base\.njk"$/m);
    assert.match(out, /^permalink: "\/leeds\/"$/m);
    assert.match(out, /## Why/);
  });
});

// Net-new pages emit markdown, so they cannot consume a component template —
// they were the last renderers still shipping presentation this platform
// invented rather than derived. These assert they now draw on the site's own
// design language, and that a site WITHOUT one is byte-for-byte unchanged.
describe('net-new pages consume the site design profile', () => {
  const PROFILE = {
    version: DESIGN_PROFILE_VERSION,
    styling: 'tailwind',
    typography: { heading: { item: 'text-lg font-medium', section: 'text-2xl' }, body: 'text-gray-600', link: 'text-blue-600' },
    layout: { container: 'max-w-3xl mx-auto', prose: 'prose' },
    components: {
      articleBody: { wrapper: 'prose prose-lg max-w-none' },
      button: { primary: 'inline-flex rounded-md bg-blue-600 px-4 py-2 text-white' },
      card: { wrapper: 'rounded-lg border border-gray-200 p-6' },
    },
  };
  const siteWithProfile = { url_file_map: { siteRoot: { designProfile: PROFILE } } };
  const siteWithNothing = { url_file_map: {} };

  const landing = {
    headline: 'Blood donation in Kathmandu',
    subheadline: 'Find a donor fast.',
    sections: [{ heading: 'Why us', body: 'Real body copy.' }],
    cta: 'Book a call',
  };

  test('a landing page CTA becomes a real button in the site\'s styling', () => {
    const out = renderLandingPageBody(landing, siteWithProfile);
    assert.match(out, /<a href="#" class="inline-flex rounded-md bg-blue-600 px-4 py-2 text-white">Book a call<\/a>/);
  });

  test('landing page sections use the site\'s card pattern', () => {
    const out = renderLandingPageBody(landing, siteWithProfile);
    assert.match(out, /<div class="rounded-lg border border-gray-200 p-6">/);
    // The heading now carries the site's own typography rather than shipping
    // as a bare markdown "## Why us" that renders unstyled — see
    // generators/lib/markdown-prose-render.js.
    assert.match(out, /<h2 class="text-2xl">Why us<\/h2>/);
    assert.match(out, /Real body copy\./);
  });

  test('the page body is wrapped in the site\'s real article presentation', () => {
    for (const render of [renderLandingPageBody, renderBlogOutlineBody, renderDirectAnswerBody]) {
      const out = render({ ...landing, title: 'T', heading: 'H', sections: landing.sections }, siteWithProfile);
      assert.match(out, /prose prose-lg max-w-none/, `${render.name} did not use the site article wrapper`);
    }
  });

  test('translations get the same article presentation', () => {
    const out = renderTranslationBody({ translatedTitle: 'Titre', translatedContent: 'Bonjour.' }, siteWithProfile);
    assert.match(out, /prose prose-lg max-w-none/);
  });

  test('a configured contentWrapper still wins over the projection', () => {
    // An explicitly configured template is a stronger statement than a
    // derived profile, so it must not be overridden by one.
    const site = {
      url_file_map: {
        siteRoot: {
          designProfile: PROFILE,
          componentTemplates: { contentWrapper: { wrapper: '<article class="explicit">{{BODY}}</article>' } },
        },
      },
    };
    const out = renderLandingPageBody(landing, site);
    assert.match(out, /<article class="explicit">/);
    assert.doesNotMatch(out, /prose prose-lg max-w-none/);
  });

  test('REGRESSION: a site with no profile is completely unchanged', () => {
    const out = renderLandingPageBody(landing, siteWithNothing);
    assert.match(out, /\[Book a call\]\(#\)/, 'CTA stays a plain markdown link');
    assert.match(out, /## Why us\n\nReal body copy\./, 'sections stay plain markdown');
    assert.doesNotMatch(out, /<div class=/, 'no HTML introduced');
  });

  test('a profile with no button/card patterns falls back per-pattern, not wholesale', () => {
    // Sparse profiles are normal — a site may have an article wrapper but no
    // card convention. Each pattern degrades on its own.
    const sparse = { url_file_map: { siteRoot: { designProfile: { ...PROFILE, components: { articleBody: PROFILE.components.articleBody } } } } };
    const out = renderLandingPageBody(landing, sparse);
    assert.match(out, /prose prose-lg max-w-none/, 'still uses the article wrapper it does have');
    // No BUTTON pattern, so the CTA stays an ordinary link rather than
    // becoming a styled button — it just carries the site's link colour now
    // instead of shipping as raw markdown.
    assert.doesNotMatch(out, /inline-flex rounded-md bg-blue-600/, 'no button pattern -> not a button');
    assert.match(out, /<a href="#" class="text-blue-600">Book a call<\/a>/);
    assert.doesNotMatch(out, /rounded-lg border border-gray-200 p-6/, 'no card pattern -> no card wrapper');
    assert.match(out, /<h2 class="text-2xl">Why us<\/h2>/, 'heading still gets site typography');
    assert.doesNotMatch(out, /rounded-lg border/);
  });

  // Confirmed live (2026-09-24): a generated blog post's own "## Subheading"
  // rendered at typography.heading.section (hero scale) — a landing page's
  // real section headings correctly use that scale, but a blog post's own
  // in-article subheading is a different role and reads far larger than the
  // site's own human-written reference post for the exact same markdown.
  test('a blog post (real permalink) gets item-scale headings, not the landing-page section scale', () => {
    const out = renderBlogOutlineBody(
      { title: 'T', sections: [{ heading: 'A subheading', body: 'Body text.' }] },
      siteWithProfile,
      { permalink: '/blog/some-post/' },
    );
    assert.match(out, /<h2 class="text-lg font-medium">A subheading<\/h2>/);
    assert.doesNotMatch(out, /<h2 class="text-2xl">/);
  });

  // Was pinned to section scale ("today's default") for a blog post with no permalink. That default was the bug: a blog target with only a `dir` has no
  // permalink, and its posts were rendered as landing pages (2026-11-25, render gate held them). A blog post is an article with or without a URL.
  test('a blog post with no permalink at all is still an article: item-scale headings, same as with a real permalink', () => {
    const out = renderBlogOutlineBody(
      { title: 'T', sections: [{ heading: 'A subheading', body: 'Body text.' }] },
      siteWithProfile,
    );
    assert.match(out, /<h2 class="text-lg font-medium">A subheading<\/h2>/);
    assert.doesNotMatch(out, /<h2 class="text-2xl">/);
  });

  test('a landing page keeps section-scale headings even when given a permalink', () => {
    const out = renderLandingPageBody(landing, siteWithProfile, { permalink: '/some-landing-page/' });
    assert.match(out, /<h2 class="text-2xl">Why us<\/h2>/);
  });
});

// Regression guard for a bug that shipped editorial instructions into published
// articles: renderBlogOutlineBody and renderDirectAnswerBody used to append
// "## FAQ topics to cover" and "## Suggested internal links" — notes ABOUT the
// article, aimed at whoever worked on it next — as real sections of the article
// itself. Survivable while a human reviewed every blog draft; not once
// blog-outline can open a PR unattended.
//
// Deliberately asserted HERE rather than left to the Quality Gate. That gate
// inspects the generator's `content` object, while the artifact actually
// committed is the markdown rendered by this module, so scaffolding introduced
// during rendering is invisible to it by construction.
describe('net-new content never publishes editorial scaffolding', () => {
  const withSuggestions = {
    title: 'Boiler care',
    heading: 'How do I bleed a radiator?',
    query: 'how to bleed a radiator',
    directAnswer: 'Turn the valve a quarter turn with a radiator key until water appears.',
    sections: [{ heading: 'Bleeding radiators', body: 'Turn the valve.' }],
    supportingSections: [{ heading: 'Tools you need', body: 'A radiator key and a cloth.' }],
    suggestedFaqTopics: ['How often should I bleed radiators?', 'What is a radiator key?'],
    suggestedInternalLinks: [{ anchorText: 'boiler servicing', targetUrl: 'https://x.com/services/boilers/' }],
  };

  for (const [name, render] of [
    ['renderBlogOutlineBody', renderBlogOutlineBody],
    ['renderDirectAnswerBody', renderDirectAnswerBody],
  ]) {
    test(`${name} omits the suggestion sections entirely`, () => {
      const out = render(withSuggestions, {});

      assert.doesNotMatch(out, /FAQ topics to cover/i, 'an instruction heading must never reach a reader');
      assert.doesNotMatch(out, /Suggested internal links/i);
      // The payloads themselves must not leak under some other heading either.
      assert.doesNotMatch(out, /How often should I bleed radiators\?/);
      assert.doesNotMatch(out, /boiler servicing/);
    });

    test(`${name} still renders the real article body`, () => {
      const out = render(withSuggestions, {});
      assert.match(out, /Turn the valve/, 'dropping scaffolding must not drop content');
      assert.match(out, /^---\n/, 'front matter is still emitted');
    });
  }

  test('suggestions are not required — absent fields render the same article', () => {
    const { suggestedFaqTopics, suggestedInternalLinks, ...bare } = withSuggestions;
    assert.equal(renderBlogOutlineBody(bare, {}), renderBlogOutlineBody(withSuggestions, {}));
  });
});

// A markdown table inside a freshly generated blog post must go through the
// same tenant-aware projectTable() call content-integrity-repair.js already
// uses to rebuild a broken table on an EXISTING page — see
// generators/lib/markdown-table-render.js. Before this, a new blog's table
// shipped as raw, unstyled `| --- |` markdown while a REPAIRED table on an
// old page got the site's real classes: two pipelines for the same problem.
describe('a markdown table inside generated content is projected through the tenant\'s table pattern', () => {
  const PROFILE = {
    version: DESIGN_PROFILE_VERSION,
    typography: { heading: { item: 'text-lg font-medium' }, body: 'text-gray-600' },
    layout: { prose: 'prose' },
    color: { border: 'border-gray-200' },
  };
  const siteWithProfile = { url_file_map: { siteRoot: { designProfile: PROFILE } } };

  const withTable = {
    title: 'Boiler brands compared',
    sections: [{
      heading: 'Comparison',
      body: 'Here is how they stack up:\n\n| Brand | Price |\n| --- | --- |\n| Worcester | £2000 |\n| Vaillant | £1800 |\n',
    }],
  };

  test('a real <table> using the site\'s own classes replaces the raw markdown table', () => {
    const out = renderBlogOutlineBody(withTable, siteWithProfile);
    assert.match(out, /<table class="w-full border-collapse">/);
    assert.match(out, /<th class="text-lg font-medium text-left">Brand<\/th>/);
    assert.match(out, /<td class="text-gray-600 text-left">Worcester<\/td>/);
    assert.doesNotMatch(out, /\| --- \| --- \|/, 'raw markdown table syntax must not reach the shipped page');
  });

  test('REGRESSION: a site with no design profile still gets a real (unstyled) table, not raw markdown', () => {
    const out = renderBlogOutlineBody(withTable, {});
    assert.match(out, /<table>/);
    assert.doesNotMatch(out, /\| --- \| --- \|/);
  });

  test('body content with no table is unaffected', () => {
    const noTable = { title: 'x', sections: [{ heading: 'H', body: 'Plain prose, no table here.' }] };
    const out = renderBlogOutlineBody(noTable, siteWithProfile);
    assert.match(out, /Plain prose, no table here\./);
  });
});

describe('renderDirectAnswerBodyTsx / renderTranslationBodyTsx — Next.js App Router variants', () => {
  const directAnswerContent = {
    query: 'What GPA do I need to study in Canada?',
    directAnswer: 'Most Canadian colleges require a minimum GPA of 2.5, though competitive programs ask for higher.',
    supportingSections: [{ heading: 'Undergraduate vs. postgraduate', body: 'Requirements differ by level.' }],
    featuredImage: { url: 'https://example.com/canada.webp', alt: 'Canada' },
  };

  test('renders valid-shaped TSX with props passed through JSON.stringify, not interpolated into JSX', () => {
    const out = renderDirectAnswerBodyTsx(directAnswerContent, {});
    assert.match(out, /import GeneratedDirectAnswer from "@\/components\/GeneratedDirectAnswer";/);
    assert.match(out, /^const answer = \{/m, 'a plain const: a Next page file may only export the names Next knows');
    assert.doesNotMatch(out, /export const answer/);
    assert.match(out, /export default function Page\(\) \{/);
    assert.match(out, /return <GeneratedDirectAnswer \{\.\.\.answer\} \/>;/);
    // The literal answer text — including its own apostrophe-free punctuation
    // — must appear only inside the JSON.stringify'd block, never spliced
    // directly into JSX.
    assert.match(out, /"directAnswer": "Most Canadian colleges require a minimum GPA of 2\.5, though competitive programs ask for higher\."/);
  });

  test('a title/answer containing quotes and braces stays valid, JSON-escaped text — never breaks the file', () => {
    const risky = {
      query: 'Is a "conditional offer" the same as {admission}?',
      directAnswer: 'Not quite — a "conditional offer" still requires meeting listed conditions.',
    };
    const out = renderDirectAnswerBodyTsx(risky, {});
    assert.doesNotThrow(() => JSON.parse(out.match(/const answer = (\{[\s\S]*?\n\});/)[1]));
  });

  test('includes alternates.canonical only when a canonicalUrl is passed, matching renderBlogOutlineBodyTsx', () => {
    const withUrl = renderDirectAnswerBodyTsx(directAnswerContent, {}, { canonicalUrl: 'https://admizzeducation.com/answers/canada-gpa' });
    assert.match(withUrl, /alternates: \{ canonical: "https:\/\/admizzeducation\.com\/answers\/canada-gpa" \}/);
    const withoutUrl = renderDirectAnswerBodyTsx(directAnswerContent, {});
    assert.doesNotMatch(withoutUrl, /alternates:/);
  });

  const translationContent = {
    sourceTitle: 'Study in Canada',
    translatedTitle: 'Étudier au Canada',
    translatedMetaDescription: 'Découvrez comment étudier au Canada.',
    translatedContent: 'Le Canada est une destination populaire pour les étudiants internationaux.',
  };

  test('renders valid-shaped TSX and never emits alternates.canonical — translation has no urlPattern to resolve', () => {
    const out = renderTranslationBodyTsx(translationContent, {});
    assert.match(out, /import GeneratedTranslation from "@\/components\/GeneratedTranslation";/);
    assert.match(out, /export const translation = \{/);
    assert.match(out, /"title": "Étudier au Canada"/);
    assert.match(out, /return <GeneratedTranslation \{\.\.\.translation\} \/>;/);
    assert.doesNotMatch(out, /alternates:/);
  });

  test('falls back to sourceTitle/sourceMetaDescription when the translated fields are absent', () => {
    const out = renderTranslationBodyTsx({ sourceTitle: 'About Us', sourceMetaDescription: 'Who we are.', translatedContent: 'x' }, {});
    assert.match(out, /"title": "About Us"/);
    assert.match(out, /description: "Who we are\."/);
  });
});

describe('renderBlogOutlineBody — siteRoot.inlineProse: "layout" (blog layout styles article prose)', () => {
  const designProfile = {
    typography: {
      heading: { section: 'text-3xl md:text-4xl lg:text-5xl font-normal text-gray-900', item: 'text-2xl md:text-3xl font-normal text-gray-900' },
      body: 'text-lg md:text-xl text-gray-600 leading-relaxed max-w-2xl',
      link: 'text-zunkiree-600 hover:underline',
    },
  };
  const wrapper = { wrapper: '<div class="container-custom py-12 md:py-20">\n{{BODY}}\n</div>' };
  const content = { title: 'Boilers', sections: [{ heading: 'Bleeding radiators', body: 'Turn the **valve** and see [the guide](/guide/).' }] };
  const mk = (extra = {}) => ({ url_file_map: { siteRoot: { designProfile, componentTemplates: { contentWrapper: wrapper }, ...extra } } });

  test('opted in: a blog post body stays plain markdown so the layout styles it', () => {
    const body = renderBlogOutlineBody(content, mk({ inlineProse: 'layout' }), { permalink: '/blog/boilers/' });
    assert.match(body, /^## Bleeding radiators$/m);
    assert.doesNotMatch(body, /text-lg md:text-xl|text-3xl|max-w-2xl|<h2|<p /);
    assert.match(body, /container-custom py-12 md:py-20/);
  });

  test('default (not opted in): unchanged, the profile classes are still projected', () => {
    const body = renderBlogOutlineBody(content, mk(), { permalink: '/blog/boilers/' });
    assert.match(body, /<h2 class="text-2xl md:text-3xl font-normal text-gray-900">Bleeding radiators<\/h2>/);
    assert.match(body, /<p class="text-lg md:text-xl/);
  });

  test('opted in but NOT an article page (a landing page permalink): still projected', () => {
    const body = renderBlogOutlineBody(content, mk({ inlineProse: 'layout' }), { permalink: '/services/boilers/' });
    assert.match(body, /<h2 class="text-3xl md:text-4xl lg:text-5xl font-normal text-gray-900">/);
  });

  // 2026-11-25: a blog target with only a `dir` (no urlPattern) renders with permalink=null. `inline` then stayed false, so the post was dressed in the
  // LANDING page's classes and ignored inlineProse:'layout'; the render gate (correctly) held it: 20px/56 characters against the site's 18px/82.
  describe('a blog post whose target has no URL pattern (permalink null) is still an article', () => {
    test('opted in: plain markdown, so the layout styles it', () => {
      const body = renderBlogOutlineBody(content, mk({ inlineProse: 'layout' }), { permalink: null });
      assert.match(body, /^## Bleeding radiators$/m);
      assert.doesNotMatch(body, /text-lg md:text-xl|text-3xl|max-w-2xl|<h2|<p /);
    });
    test('not opted in: article-scale (item) headings, never the landing page section scale', () => {
      const body = renderBlogOutlineBody(content, mk(), { permalink: null });
      assert.match(body, /<h2 class="text-2xl md:text-3xl font-normal text-gray-900">Bleeding radiators<\/h2>/);
      assert.doesNotMatch(body, /text-3xl md:text-4xl lg:text-5xl/);
    });
    test('a tenant that declares the blog target a section page keeps the section styling (config still wins)', () => {
      const site = { url_file_map: { newContentTargets: { 'blog-outline': { dir: 'src/blog', pageRole: 'section-page' } }, siteRoot: { designProfile, componentTemplates: { contentWrapper: wrapper }, inlineProse: 'layout' } } };
      const body = renderBlogOutlineBody(content, site, { permalink: null });
      assert.match(body, /<h2 class="text-3xl md:text-4xl lg:text-5xl font-normal text-gray-900">/);
    });
    test('other page types without a permalink are unchanged (a landing page is still a section page)', () => {
      const body = renderLandingPageBody({ headline: 'Boilers', sections: [{ heading: 'Bleeding radiators', body: 'Turn the valve.' }] }, mk({ inlineProse: 'layout' }), { permalink: null });
      assert.doesNotMatch(body, /^## Bleeding radiators$/m);
    });
  });
});

describe('renderBlogOutlineBody — page role from evidence, not the URL regex', () => {
  const content = { title: 'T', metaDescription: 'd', sections: [{ heading: 'Why it matters', body: 'Some body text here.' }] };
  const profile = { version: 2, typography: { body: 'BODYCLS', heading: { item: 'ITEMCLS', section: 'SECTIONCLS' } }, layout: { prose: 'max-w-prose' } };
  const site = { url_file_map: { siteRoot: { designProfile: profile } } };

  test('a post under a prefix the regex does not know is projected as inline (article) prose', () => {
    // /recursos/ classifies 'other' via classifyPageType, which used to mean
    // section/hero scale. The action type is decisive: a blog post is an article body.
    const unknownPrefix = renderBlogOutlineBody(content, site, { permalink: '/recursos/mi-post/' });
    const knownPrefix = renderBlogOutlineBody(content, site, { permalink: '/blog/mi-post/' });
    const headingClass = (html) => (html.match(/<h2[^>]*class="([^"]*)"/) || [])[1];
    assert.equal(headingClass(unknownPrefix), headingClass(knownPrefix));
  });
});

import { renderBlogOutlineBodyTsx as _renderPost } from './newpage-render.js';
import { test as _t } from 'node:test';
import _assert from 'node:assert/strict';
_t('blog TSX: quickAnswer / faqItems / Sources are emitted only when the draft really has them (never invented)', () => {
  const base = { title: 'A Post', metaDescription: 'd', sections: [{ heading: 'H', body: 'b' }] };
  const bare = _renderPost(base, {}, { canonicalUrl: 'https://x.com/a-post' });
  _assert.doesNotMatch(bare, /quickAnswer|faqItems|"Sources"/);
  const full = _renderPost({ ...base, quickAnswer: 'A real answer-first summary sentence.', faqItems: [{ question: 'Q?', answer: 'A.' }], sources: [{ label: 'GOV.UK', url: 'https://www.gov.uk/x' }, { label: 'bad', url: 'http://no' }] }, {}, { canonicalUrl: 'https://x.com/a-post' });
  _assert.match(full, /"quickAnswer": "A real answer-first/);
  _assert.match(full, /"faqItems": \[/);
  _assert.match(full, /"heading": "Sources"/);
  _assert.match(full, /\[GOV\.UK\]\(https:\/\/www\.gov\.uk\/x\)/);
  _assert.doesNotMatch(full, /http:\/\/no/);
});

_t('blog TSX: `post` is NOT exported by default (Next rejects extra page exports) — only when the site opts in', () => {
  const c = { title: 'A Post', metaDescription: 'd', sections: [{ heading: 'H', body: 'b' }] };
  _assert.match(_renderPost(c, {}, {}), /^const post = /m);
  _assert.doesNotMatch(_renderPost(c, {}, {}), /export const post/);
  _assert.match(_renderPost(c, { url_file_map: { newContentTargets: { 'blog-outline': { exportPost: true } } } }, {}), /^export const post = /m);
});

describe('Next.js page files: no extra exports, and the post carries its real public path', () => {
  const answerContent = { query: 'What GPA do I need?', directAnswer: 'About 2.5.' };
  test('direct-answer data is a plain const by default and exported only when the site opts in', () => {
    assert.doesNotMatch(renderDirectAnswerBodyTsx(answerContent, {}), /export const answer/);
    const opted = { url_file_map: { newContentTargets: { 'direct-answer': { exportAnswer: true } } } };
    assert.match(renderDirectAnswerBodyTsx(answerContent, opted), /export const answer = \{/);
  });
  test('the generated page file exports only default and metadata', () => {
    const out = renderDirectAnswerBodyTsx(answerContent, {}, { canonicalUrl: 'https://admizzeducation.com/answers/gpa' });
    const exports = [...out.matchAll(/^export (?:const|default function) (\w+)/gm)].map((m) => m[1]);
    assert.deepEqual(exports.sort(), ['Page', 'metadata']);
  });
  const post = { title: 'UK Student Visa Cost 2027', sections: [{ heading: 'Costs', body: 'Three costs.' }] };
  test('a blog post gets path from its canonical URL, so the component never falls back to /blogs/<slug>', () => {
    const out = renderBlogOutlineBodyTsx(post, {}, { canonicalUrl: 'https://admizzeducation.com/uk-student-visa-cost-2027' });
    const props = JSON.parse(out.match(/const post = (\{[\s\S]*?\n\});/)[1]);
    assert.equal(props.path, '/uk-student-visa-cost-2027');
    assert.ok(!/export const post/.test(out));
  });
  test('a trailing slash is dropped from path, and no canonical means no path (the old behaviour)', () => {
    const slash = renderBlogOutlineBodyTsx(post, {}, { canonicalUrl: 'https://admizzeducation.com/answers/x/' });
    assert.equal(JSON.parse(slash.match(/const post = (\{[\s\S]*?\n\});/)[1]).path, '/answers/x');
    const none = renderBlogOutlineBodyTsx(post, {});
    assert.equal('path' in JSON.parse(none.match(/const post = (\{[\s\S]*?\n\});/)[1]), false);
  });
});

describe('canonical is absolute on generated Next.js pages', () => {
  const site = { website_domain: 'https://admizzeducation.com/' };
  test('a path is completed from the site domain; an absolute URL is untouched; no domain leaves the path as given', () => {
    assert.equal(absoluteCanonical('/some-post', site), 'https://admizzeducation.com/some-post');
    assert.equal(absoluteCanonical('https://other.example/x', site), 'https://other.example/x');
    assert.equal(absoluteCanonical('/some-post', {}), '/some-post');
    assert.equal(absoluteCanonical(null, site), null);
  });
  test('a bare domain without a scheme still works', () => {
    assert.equal(absoluteCanonical('/p', { website_domain: 'zennly.io' }), 'https://zennly.io/p');
  });
  test('a blog post given only a path gets the full canonical AND its path prop', () => {
    const out = renderBlogOutlineBodyTsx({ title: 'A Post', sections: [{ heading: 'H', body: 'b' }] }, site, { canonicalUrl: '/a-post' });
    assert.match(out, /alternates: \{ canonical: "https:\/\/admizzeducation\.com\/a-post" \}/);
    assert.equal(JSON.parse(out.match(/const post = (\{[\s\S]*?\n\});/)[1]).path, '/a-post');
  });
  test('a direct answer given only a path gets the full canonical', () => {
    const out = renderDirectAnswerBodyTsx({ query: 'Q?', directAnswer: 'A.' }, site, { canonicalUrl: '/answers/q' });
    assert.match(out, /canonical: "https:\/\/admizzeducation\.com\/answers\/q"/);
  });
});

describe('renderBlogOutlineBody — verified sources (blog standard)', () => {
  const content = { title: 'Cost of moving', sections: [{ heading: 'Costs', body: 'Text.' }],
    sources: [{ label: 'Stamp Duty Land Tax: residential rates', url: 'https://www.gov.uk/stamp-duty-land-tax/residential-property-rates' }, { label: 'Bad', url: 'http://insecure.example/x' }, { label: '', url: 'https://www.gov.uk/y' }] };
  test('a site whose posts declare `sources:` gets it in front matter in the name/url shape, and no body section', () => {
    const out = renderBlogOutlineBody(content, {}, { sourcesInFrontMatter: true });
    assert.match(out, /sources:\n  - name: "Stamp Duty Land Tax: residential rates"\n    url: "https:\/\/www\.gov\.uk\/stamp-duty-land-tax\/residential-property-rates"\n---/);
    assert.doesNotMatch(out, /## Sources/);
    assert.doesNotMatch(out, /insecure\.example/);
  });
  test('every other site gets a visible Sources section at the end; only https links with a label are written', () => {
    const out = renderBlogOutlineBody(content, {});
    assert.match(out, /## Sources\n\n- \[Stamp Duty Land Tax: residential rates\]\(https:\/\/www\.gov\.uk\/stamp-duty-land-tax\/residential-property-rates\)/);
    assert.doesNotMatch(out, /^sources:/m);
    assert.doesNotMatch(out, /insecure\.example/);
  });
  test('a draft with no verified sources renders exactly as before: no Sources anywhere', () => {
    const out = renderBlogOutlineBody({ title: 'T', sections: [{ heading: 'H', body: 'B.' }] }, {}, { sourcesInFrontMatter: true });
    assert.doesNotMatch(out, /sources|Sources/);
  });
});

// A markdown site's blog post used to be written WITHOUT its FAQ answers (they stayed on the draft). Now the FAQ is in the published file.
describe('a blog post publishes its FAQ', async () => {
  const { renderBlogOutlineBody, renderFaqBlock } = await import('./newpage-render.js');
  const SITE = { id: 1, url_file_map: {} };
  const CONTENT = { title: 'T', metaDescription: 'D', sections: [{ heading: 'One', body: 'Text one.' }], faqItems: [{ question: 'How long?', answer: 'About a week & a day.' }, { question: 'Who?', answer: 'Anyone.' }], sources: [{ label: 'GOV.UK', url: 'https://www.gov.uk/x' }] };
  const TEMPLATE = { wrapper: '<div class="faq"><h3 class="h">Frequently asked questions</h3>{{ROWS}}</div>', row: '<div class="row"><p class="q">{{QUESTION}}</p><p>{{ANSWER}}</p></div>' };

  test('with the site\'s own FAQ design: its wrapper and row, filled in, between the FAQ markers', () => {
    const body = renderBlogOutlineBody(CONTENT, SITE, { faqTemplate: TEMPLATE });
    assert.match(body, /<!-- SEOAI:FAQ:START --><div class="faq"><h3 class="h">Frequently asked questions<\/h3><div class="row"><p class="q">How long\?<\/p><p>About a week &amp; a day\.<\/p><\/div>/);
    assert.match(body, /<\/div><!-- SEOAI:FAQ:END -->/);
  });
  test('with no learned design: a plain Frequently asked questions section, still between the markers', () => {
    const body = renderBlogOutlineBody(CONTENT, SITE, {});
    assert.match(body, /<!-- SEOAI:FAQ:START -->\n\n## Frequently asked questions\n\n### How long\?\n\nAbout a week & a day\./);
    assert.match(body, /<!-- SEOAI:FAQ:END -->/);
  });
  test('the FAQ comes after the sections and before the sources', () => {
    const body = renderBlogOutlineBody(CONTENT, SITE, {});
    assert.ok(body.indexOf('## One') < body.indexOf('SEOAI:FAQ:START') && body.indexOf('SEOAI:FAQ:END') < body.indexOf('## Sources'));
  });
  test('a post with no FAQ items is written exactly as before', () => {
    const body = renderBlogOutlineBody({ ...CONTENT, faqItems: [] }, SITE, { faqTemplate: TEMPLATE });
    assert.ok(!body.includes('SEOAI:FAQ'));
    assert.equal(renderFaqBlock([{ question: 'q', answer: 'a' }]).includes('## Frequently asked questions'), true);
  });
});

import { renderFaqBlock as renderFaqSafe } from './newpage-render.js';
test('a $ in a FAQ question or answer is written as typed, and cannot pull the template placeholders in', () => {
  const template = { wrapper: '<div>{{ROWS}}</div>', row: '<p>{{QUESTION}}</p><p>{{ANSWER}}</p>' };
  const out = renderFaqSafe([{ question: 'Cost in US$$?', answer: "It is $& for $' and $$5." }], template);
  assert.match(out, /<p>Cost in US\$\$\?<\/p>/);
  assert.match(out, /It is \$&amp; for \$' and \$\$5\./);
  assert.doesNotMatch(out, /\{\{(ANSWER|QUESTION|ROWS)\}\}/);
});

describe('blog front matter against a site with a fixed category list and an object `cover`', () => {
  const content = { title: 'T', metaDescription: 'D', category: 'Insights', featuredImage: { url: 'https://images.pexels.com/x.jpg', alt: 'a', photographer: 'P' }, sections: [{ heading: 'H', body: 'B' }] };
  const opts = { fieldNames: { description: 'excerpt' }, allowedCategories: ['AEO Know-How', 'News'], frontMatterDefaults: { author: 'superrank-team', category: 'AEO Know-How', cover: { kind: 'agent' } } };
  test('a category the site does not use is dropped, so the site\'s own default applies', () => {
    const b = renderBlogOutlineBody(content, {}, opts);
    assert.match(b, /category: "AEO Know-How"/); assert.doesNotMatch(b, /Insights/);
  });
  test('a category the site does use (any letter case) is kept as the site spells it', () => {
    assert.match(renderBlogOutlineBody({ ...content, category: 'news' }, {}, opts), /category: "News"/);
  });
  test('the image goes under featuredImage and `cover` stays the artwork object', () => {
    const b = renderBlogOutlineBody(content, {}, opts);
    assert.match(b, /featuredImage: "https:\/\/images\.pexels\.com\/x\.jpg"/); assert.match(b, /cover:\n  kind: "agent"/);
  });
  test('with no category list known (no siblings read) the draft category is used as before', () => {
    assert.match(renderBlogOutlineBody(content, {}, { fieldNames: {} }), /category: "Insights"/);
  });
});

test('a direct answer in the blog folder leaves the <h1> to the post layout', () => {
  const content = { heading: 'What is X?', directAnswer: 'X is a thing.' };
  const site = (dir) => ({ url_file_map: { newContentTargets: { 'blog-outline': { dir: 'src/blog' }, 'direct-answer': { dir } } } });
  assert.doesNotMatch(renderDirectAnswerBody(content, site('src/blog')), /^# /m);
  assert.match(renderDirectAnswerBody(content, site('src/answers')), /^# What is X\?/m);
});
