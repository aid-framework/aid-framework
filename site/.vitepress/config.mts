import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitepress';
import { currentVersion } from '../scripts/site-version.mjs';

const SITE_ORIGIN = 'https://aid-framework.github.io';
const BASE = '/aid-framework/';
const REPOSITORY = 'https://github.com/aid-framework/aid-framework';

/**
 * A file in the repository, addressed from this config.
 *
 * The visualiser page compiles a spec in the browser, so it imports the same validator and
 * gates the CLI runs rather than a second implementation of them. Those modules live in the
 * workspace packages, which have no `node_modules` link from `site/` (they are pnpm
 * workspace packages, not site dependencies), so they are reached by path.
 */
const repoFile = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));

/**
 * Workspace packages write their relative imports with the `.js` extension, because they
 * are compiled as ESM and Node will not guess. The files on disk are `.ts`, and neither
 * Vite nor esbuild rewrites one to the other, so a package imported from this site by
 * source would fail to resolve the moment it imports a sibling.
 *
 * Rewriting `./x.js` to `./x.ts` when that file exists is safe in both directions: a real
 * `.js` still wins, and nothing under `node_modules` has a `.ts` sibling to be confused by.
 */
function typescriptSourceImports(): Plugin {
  return {
    name: 'aid-typescript-source-imports',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (importer === undefined || !source.startsWith('.') || !source.endsWith('.js')) {
        return null;
      }
      const rewritten = `${source.slice(0, -'.js'.length)}.ts`;
      const resolved = await this.resolve(rewritten, importer, { ...options, skipSelf: true });
      return resolved === null ? null : resolved.id;
    },
  };
}

const WORKSPACE_ALIASES: Record<string, string> = {
  '@aid-framework/spec': repoFile('packages/spec/src/index.ts'),
  '@aid-framework/ir': repoFile('packages/ir/src/index.ts'),
  // `packages/cli/src/visualize/*` draws the picture `aid visualize` serves: `document.ts`
  // turns spec text into either a graph or the diagnostics that refused it, and `lower.ts`
  // is the one piece of the compiler the browser can run -- the same gates, with the target
  // capability declarations passed in rather than reached for on disk.
  '@aid-visualize/graph': repoFile('packages/cli/src/visualize/graph.ts'),
  '@aid-visualize/architecture': repoFile('packages/cli/src/visualize/architecture.ts'),
  '@aid-visualize/layout': repoFile('packages/cli/src/visualize/layout.ts'),
  '@aid-visualize/page': repoFile('packages/cli/src/visualize/page.ts'),
  '@aid-visualize/document': repoFile('packages/cli/src/visualize/document.ts'),
  '@aid-visualize/lower': repoFile('packages/cli/src/lower.ts'),
};

const CAPABILITIES_MODULE = 'virtual:aid-capabilities';

/**
 * The target capability declarations, as build-time data.
 *
 * `runGates` refuses a spec that asks a target for something it does not publish, and it
 * learns what each target publishes from the generator manifests -- which the browser cannot
 * read, because the generators are node modules. So the declarations are read here, once, by
 * the same parser the support page uses, and handed to the page as a module.
 *
 * Reading them at build time rather than committing a generated copy is deliberate: a
 * committed copy is a second source of truth that goes stale quietly, and the gates it feeds
 * are the reason the page is worth having. A target that gains a capability changes the page
 * on the next build, with nothing to regenerate.
 */
function aidCapabilities(): Plugin {
  const resolvedId = `\0${CAPABILITIES_MODULE}`;
  return {
    name: 'aid-capabilities',
    resolveId(source) {
      return source === CAPABILITIES_MODULE ? resolvedId : null;
    },
    async load(id) {
      if (id !== resolvedId) return null;
      const { targetCapabilities } = await import('../scripts/support-data.mjs');
      const declarations = targetCapabilities();
      return `export default ${JSON.stringify(declarations)};`;
    },
  };
}

const SAMPLES_MODULE = 'virtual:aid-samples';

/**
 * The example specs the visualiser page can load, read from this repository at build time.
 *
 * Copying a spec into the page would make it a second declaration that nothing compiles, so
 * it would go stale the first time the language moved and then draw a refusal on the page
 * meant to introduce the framework. Reading the examples keeps the page showing what ships.
 */
const SAMPLE_SPECS: { id: string; label: string; file: string }[] = [
  {
    id: 'warranty-claims',
    label: 'Warranty claims: enterprise profile, Kubernetes and container deployments',
    file: 'examples/scenarios/warranty-claims/app/app.spec.yaml',
  },
  {
    id: 'support-copilot',
    label: 'Support copilot: standard profile, one agent loop',
    file: 'examples/support-copilot/app/app.spec.yaml',
  },
];

function aidSamples(): Plugin {
  const resolvedId = `\0${SAMPLES_MODULE}`;
  return {
    name: 'aid-samples',
    resolveId(source) {
      return source === SAMPLES_MODULE ? resolvedId : null;
    },
    load(id) {
      if (id !== resolvedId) return null;
      const samples = SAMPLE_SPECS.map((sample) => ({
        id: sample.id,
        label: sample.label,
        specPath: sample.file,
        yaml: readFileSync(repoFile(sample.file), 'utf8'),
      }));
      return `export default ${JSON.stringify(samples)};`;
    },
  };
}

const SITE_NAME = 'AID Framework';

/**
 * The fallback description, used by the homepage and by any page that forgets to declare
 * one. It is the site's own tagline, so a page that renders it in `og:description` is
 * describing the project rather than the page it is on; `scripts/check-head.mjs` fails a
 * non-home page that does exactly that.
 */
const SITE_DESCRIPTION =
  'An open framework for governed AI agents: compile one YAML spec to Python or TypeScript services you own, with build-time gates, composable packs, safe overlays, portfolio reporting and enterprise evidence.';

/**
 * The footer names the version the shipped manifests declare, not a hand-edited string and
 * not the newest tag: tags `v0.1.40`-`v0.1.43` exist without a release. `currentVersion()`
 * returns `null` when the manifests disagree, and the footer then omits the version rather
 * than claiming one.
 */
const latestRelease = currentVersion();

/**
 * The bare version the homepage states, and the token it appears as in the Markdown.
 * `unknown` is the honest fallback when `currentVersion()` cannot name one, because the
 * shipped manifests disagree rather than being absent.
 */
const shippedVersion = latestRelease === null ? 'unknown' : latestRelease.replace(/^v/, '');
const VERSION_TOKEN = /\{\{\s*AID_VERSION\s*\}\}/g;

/**
 * Licence, notice and security policy are linked to their repository copies, which stay the
 * single source of truth; the site never restates their text.
 */
const LEGAL_LINKS = [
  `<a href="${REPOSITORY}/blob/main/LICENSE">Licence</a>`,
  `<a href="${REPOSITORY}/blob/main/NOTICE">Notice</a>`,
  `<a href="${REPOSITORY}/blob/main/SECURITY.md">Security</a>`,
].join(' · ');

/**
 * GitHub Pages serves `/guide/concepts` and `/guide/concepts.html` for the same
 * file, and `/` and `/index.html` likewise. `cleanUrls` decides which links
 * VitePress emits; it does not stop the server accepting the other form. Without
 * a canonical tag each page is reachable at two URLs, and a crawler is free to
 * index the duplicate — so every page declares which URL is authoritative.
 */
function canonicalUrl(relativePath: string): string {
  const page = relativePath.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '');
  return `${SITE_ORIGIN}${BASE}${page}`;
}

/**
 * The content root is the repository's `docs/` directory, so a document has exactly one
 * copy: the site renders it where it already lives instead of owning a duplicate.
 *
 * `srcExclude` keeps the internal documents — the design document, the contributor guide,
 * the four layer deep-dives, and the RFCs — out of the published site while leaving them in
 * the repository. They are cited by section number from `CONTRIBUTING.md`, the package READMEs
 * and source comments, so deleting them would leave those references pointing at nothing;
 * publishing them would put build-internals in front of a reader looking for the product.
 *
 * `rfcs` is excluded for a sharper reason than the rest: an RFC is a *proposal*, and the home
 * page exists to explain and sell what ships. A roadmap of phases, effort estimates and
 * "specified but not built" entries is the opposite of that promise, and a reader who found
 * it would reasonably read a plan as a commitment. The document stays in the repository,
 * where a reviewer and `git log` can find it, and out of the product site entirely.
 */
export default defineConfig({
  title: SITE_NAME,
  description: SITE_DESCRIPTION,
  lang: 'en-GB',
  base: BASE,
  srcDir: '../docs',
  srcExclude: [
    'design.md',
    'contributing.md',
    'rfcs/**',
    'guide/spec-to-ir.md',
    'guide/ir-to-generator.md',
    'guide/generator-to-runtime.md',
    'guide/runtime-to-cli.md',
  ],
  cleanUrls: true,
  lastUpdated: false,
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/aid-framework/favicon.svg' }],
    ['meta', { name: 'theme-color', content: '#0b1020' }],
    [
      'meta',
      {
        name: 'google-site-verification',
        content: 'URgYOLgzCY-V-CbXInuNNyseZdk3NOCpVA5K6nTz9Mw',
      },
    ],
  ],
  transformHead({ pageData }) {
    // The generated 404 page is not addressable, so a canonical would point at a
    // URL that never resolves. It is already excluded from the sitemap, and it has
    // no title or description worth sharing.
    if (/(^|\/)404\.md$/.test(pageData.relativePath)) return [];

    const url = canonicalUrl(pageData.relativePath);
    const isHome = /(^|\/)index\.md$/.test(pageData.relativePath);
    const pageTitle = typeof pageData.title === 'string' ? pageData.title.trim() : '';
    const title =
      pageTitle === '' || pageTitle === SITE_NAME ? SITE_NAME : `${pageTitle} | ${SITE_NAME}`;
    const declared = pageData.frontmatter.description;
    const description =
      typeof declared === 'string' && declared.trim() !== '' ? declared.trim() : SITE_DESCRIPTION;

    return [
      ['link', { rel: 'canonical', href: url }],
      // Open Graph and Twitter card tags. Without them a shared link renders as a bare
      // URL: the crawler keeps the page title and finds no summary, or scrapes body text
      // that starts mid-sentence. `twitter:card` is `summary` rather than
      // `summary_large_image` because the site ships no social preview image, and a card
      // that promises an image it does not have renders worse than one that does not.
      ['meta', { property: 'og:type', content: isHome ? 'website' : 'article' }],
      ['meta', { property: 'og:site_name', content: SITE_NAME }],
      ['meta', { property: 'og:title', content: title }],
      ['meta', { property: 'og:description', content: description }],
      ['meta', { property: 'og:url', content: url }],
      ['meta', { property: 'og:locale', content: 'en_GB' }],
      ['meta', { name: 'twitter:card', content: 'summary' }],
      ['meta', { name: 'twitter:title', content: title }],
      ['meta', { name: 'twitter:description', content: description }],
    ];
  },
  /**
   * VitePress's appearance switch names itself in `onMounted`, from
   * `themeConfig.lightModeSwitchTitle` / `darkModeSwitchTitle`, and it sets only
   * `title` — never `aria-label`. Until the theme hydrates, the emitted button is
   * an unnamed `role="switch"`, which is what a screen reader reaches if the script
   * has not run. Naming it in the HTML makes the name part of the document instead
   * of a side effect of hydration; `title` keeps the hover hint, and `aria-label`
   * wins over it for assistive technology.
   */
  transformHtml(html) {
    return (
      html
        .replace(
          /(<button class="VPSwitch VPSwitchAppearance"[^>]*?role="switch")/g,
          '$1 aria-label="Switch colour theme"',
        )
        /**
         * The home layout renders its content straight into `<div class="VPContent">`,
         * while a content page gets a real `<main>` inside it. The homepage therefore had
         * no main landmark, and the only `<article>` elements on it are feature cards, so a
         * landmark rule that accepted `article` passed on the cards and hid the gap.
         *
         * `role="main"` on the wrapper makes the skip link's `#VPContent` target an actual
         * landmark. It is limited to the home variant because on a content page the same
         * wrapper also holds the sidebar and the outline.
         */
        .replace(/(<div class="VPContent is-home" id="VPContent")/g, '$1 role="main"')
    );
  },
  // The trailing slash on `hostname` is load-bearing. VitePress emits page paths
  // without a leading slash (`guide/getting-started`), and the sitemap library
  // resolves them with `new URL(path, hostname)`. Without the slash the base
  // directory is treated as a file and `/aid-framework/` is dropped from every
  // URL; with a leading-slash path it would be dropped too.
  sitemap: {
    hostname: `${SITE_ORIGIN}${BASE}`,
  },
  themeConfig: {
    /**
     * VitePress names the not-found link "go to home" but draws it as "Take me home",
     * so the accessible name does not contain the visible text (WCAG 2.5.3). Naming it
     * after its own text closes the gap; `check-browser-a11y.mjs` verifies it.
     */
    notFound: { linkLabel: 'Take me home' },
    nav: [
      { text: 'Guide', link: '/guide/getting-started' },
      { text: 'Usage', link: '/usage' },
      { text: 'Features', link: '/features' },
      { text: 'Visualize', link: '/visualize' },
      { text: 'Reference', link: '/reference/spec' },
      { text: 'Walkthroughs', link: '/walkthroughs/support-copilot' },
    ],
    sidebar: {
      '/guide/': [
        {
          text: 'Guide',
          items: [
            { text: 'Getting started', link: '/guide/getting-started' },
            { text: 'Writing a spec', link: '/guide/writing-a-spec' },
            { text: 'The generated tree', link: '/guide/generated-tree' },
            { text: 'Serving an app', link: '/guide/serving' },
            { text: 'Delivering at scale', link: '/guide/delivery' },
            { text: 'Running a portfolio across projects', link: '/guide/portfolio' },
            { text: 'Composable packs', link: '/guide/packs' },
            { text: 'Support tiers and enterprise coverage', link: '/guide/support-tiers' },
            { text: 'Tenants and isolation', link: '/guide/tenancy' },
            { text: 'Production feedback at fleet scale', link: '/guide/production-feedback' },
            { text: 'Operating runbooks', link: '/guide/operations' },
            { text: 'Practice KPIs', link: '/guide/practice-kpis' },
            { text: 'Responding to an agent incident', link: '/guide/incident-response' },
            { text: 'What AID enforces, and what stays yours', link: '/guide/boundary' },
            { text: 'Improving an agent over time', link: '/guide/improvement-loop' },
            { text: 'Concepts', link: '/guide/concepts' },
          ],
        },
      ],
      '/reference/': [
        {
          text: 'Reference',
          items: [
            { text: 'Spec', link: '/reference/spec' },
            { text: 'Spec changelog', link: '/reference/spec-changelog' },
            { text: 'CLI', link: '/reference/cli' },
            { text: 'Targets', link: '/reference/targets' },
            { text: 'Support', link: '/reference/support' },
            { text: 'Eval metrics', link: '/reference/eval-metrics' },
            { text: 'Conformance', link: '/reference/conformance' },
          ],
        },
      ],
      '/walkthroughs/': [
        {
          text: 'Walkthroughs',
          items: [
            { text: 'Support copilot', link: '/walkthroughs/support-copilot' },
            { text: 'Guarded reply', link: '/walkthroughs/guarded-reply' },
            { text: 'Enterprise profile', link: '/walkthroughs/enterprise-profile' },
            { text: 'Delivery controls', link: '/walkthroughs/delivery-controls' },
            { text: 'Trace export and agent evals', link: '/walkthroughs/observability-export' },
            { text: 'Production trace archive and retrieval', link: '/walkthroughs/trace-archive' },
            { text: 'Promotion gate and feedback', link: '/walkthroughs/promotion-gate' },
            { text: 'Overlays and the fleet table', link: '/walkthroughs/overlays-and-fleet' },
            { text: 'One report across the fleet', link: '/walkthroughs/fleet-report' },
            { text: 'Alarms you can only declare', link: '/walkthroughs/fleet-alerts' },
            { text: 'The exporter behind the export', link: '/walkthroughs/otel-exporter' },
          ],
        },
      ],
      '/': [
        {
          text: 'Start here',
          items: [
            { text: 'Getting started', link: '/guide/getting-started' },
            { text: 'Usage', link: '/usage' },
            { text: 'Concepts', link: '/guide/concepts' },
            { text: 'Migrations', link: '/migration' },
            { text: 'Troubleshooting', link: '/troubleshooting' },
          ],
        },
        {
          text: 'Reference',
          items: [
            { text: 'Spec', link: '/reference/spec' },
            { text: 'Spec changelog', link: '/reference/spec-changelog' },
            { text: 'CLI', link: '/reference/cli' },
            { text: 'Targets', link: '/reference/targets' },
            { text: 'Support', link: '/reference/support' },
            { text: 'Eval metrics', link: '/reference/eval-metrics' },
            { text: 'Conformance', link: '/reference/conformance' },
          ],
        },
      ],
    },
    search: { provider: 'local' },
    outline: { level: [2, 3] },
    editLink: {
      pattern: 'https://github.com/aid-framework/aid-framework/edit/main/docs/:path',
      text: 'Edit this page',
    },
    docFooter: { prev: 'Previous', next: 'Next' },
    footer: {
      message: [
        latestRelease === null ? null : `Latest release ${latestRelease}`,
        'Released under the Apache-2.0 licence',
        LEGAL_LINKS,
      ]
        .filter((part) => part !== null)
        .join(' · '),
      copyright: 'AID Framework contributors',
    },
  },
  markdown: {
    /**
     * The default GitHub themes put comments and punctuation below 4.5:1 on the code
     * block background. The high-contrast variants keep the same hues and raise the
     * foregrounds; `check-browser-a11y.mjs` measures every page in both themes, so a
     * later theme change cannot quietly regress this.
     */
    theme: { light: 'github-light-high-contrast', dark: 'github-dark-high-contrast' },
    /**
     * Substitute the release version into the prose. A Vue interpolation would not work:
     * Vite's `define` does not reach a render function generated from Markdown, so the
     * token would render as empty text. Replacing the text token keeps the output literal.
     */
    config(md) {
      md.core.ruler.push('aid-version', (state) => {
        for (const token of state.tokens) {
          if (token.type !== 'inline' || token.children === null) continue;
          for (const child of token.children) {
            if (child.type !== 'text') continue;
            child.content = child.content.replaceAll(VERSION_TOKEN, shippedVersion);
          }
        }
        return true;
      });
    },
  },
  vite: {
    resolve: {
      alias: WORKSPACE_ALIASES,
    },
    plugins: [typescriptSourceImports(), aidCapabilities(), aidSamples()],
    server: {
      fs: {
        // The content root sits one level above the VitePress project root.
        allow: ['..'],
      },
    },
  },
});
