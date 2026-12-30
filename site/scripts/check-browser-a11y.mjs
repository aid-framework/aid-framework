/**
 * The behaviour gate: loads the built site in a real browser.
 *
 * `check-a11y.mjs` reads the HTML a browser receives on the first byte. That cannot see
 * contrast, because the values come from CSS custom properties, and it cannot see
 * anything that only exists after hydration. This script fills both gaps:
 *
 *   1. axe-core on every built page in light and dark, failing on `serious` and
 *      `critical` violations of WCAG 2.0/2.1/2.2 A and AA.
 *   2. Keyboard checks for the things axe does not model: focus after the skip link,
 *      focus into and out of the search dialog, focus into and out of the mobile
 *      navigation, and the accessible name of the search control.
 *
 * Run `pnpm docs:build` first. `A11Y_BROWSER_CHANNEL` selects an installed browser instead
 * of Playwright's download; CI sets it to `chrome`, which needs no Playwright browser and no
 * apt, so the check cannot fail on a browser install. Unset, Playwright's bundled Chromium
 * is used and `pnpm exec playwright install chromium` has to have run.
 */
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import AxeBuilder from '@axe-core/playwright';
import { chromium } from 'playwright';

const distRoot = fileURLToPath(new URL('../.vitepress/dist', import.meta.url));
const HOST = '127.0.0.1';
const BASE = '/aid-framework/';
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const SEARCH_SHORTCUT = process.platform === 'darwin' ? 'Meta+K' : 'Control+K';

const MIME = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.gif', 'image/gif'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.jpeg', 'image/jpeg'],
  ['.jpg', 'image/jpeg'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.ttf', 'font/ttf'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.webp', 'image/webp'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
]);

const failures = [];
const advisories = [];

/**
 * @param {boolean} condition
 * @param {string} label
 * @param {string} [detail]
 * @returns {boolean}
 */
function check(condition, label, detail) {
  if (condition) {
    console.log(`[browser-a11y] ok   ${label}`);
  } else {
    const line = detail === undefined ? label : `${label} (${detail})`;
    failures.push(line);
    console.error(`[browser-a11y] FAIL ${line}`);
  }
  return condition;
}

/**
 * @param {{ target: (string | string[])[]; any?: { data?: Record<string, unknown> }[] }} node
 * @returns {string} the selector, plus the measured colours when axe recorded them.
 */
function describeNode(node) {
  const target = node.target.map(String).join(' ');
  const data = node.any?.[0]?.data ?? {};
  const ratio = data.contrastRatio;
  if (typeof ratio !== 'number') return target;
  return `${target}: ${String(data.fgColor)} on ${String(data.bgColor)} = ${ratio.toFixed(2)}:1`;
}

/**
 * @param {string} dir
 * @returns {string[]} every `.html` file below `dir`, sorted.
 */
function htmlFiles(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...htmlFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.html')) found.push(full);
  }
  return found.sort();
}

/**
 * @param {string} file
 * @returns {string} the route the file is served at, including the Pages base path.
 */
function routeOf(file) {
  const rel = relative(distRoot, file).split(sep).join('/');
  if (rel === 'index.html') return BASE;
  if (rel.endsWith('/index.html')) return `${BASE}${rel.slice(0, -'index.html'.length)}`;
  return `${BASE}${rel.slice(0, -'.html'.length)}`;
}

/**
 * @param {string} pathname
 * @returns {string | null} the file to send, or null when it does not exist.
 */
function resolve(pathname) {
  if (!pathname.startsWith(BASE)) return null;

  let rel;
  try {
    rel = decodeURIComponent(pathname.slice(BASE.length));
  } catch {
    return null;
  }
  if (rel.includes('..')) return null;

  const candidates =
    rel === '' || rel.endsWith('/')
      ? [`${rel}index.html`]
      : [rel, `${rel}.html`, `${rel}/index.html`];

  for (const candidate of candidates) {
    const file = join(distRoot, candidate);
    if (!file.startsWith(distRoot + sep)) continue;
    if (existsSync(file) && statSync(file).isFile()) return file;
  }
  return null;
}

if (!existsSync(distRoot)) {
  console.error(`[browser-a11y] no build at ${distRoot}; run "pnpm docs:build" first`);
  process.exit(1);
}

const pages = htmlFiles(distRoot).map((file) => ({
  label: relative(distRoot, file),
  route: routeOf(file),
}));

if (pages.length === 0) {
  console.error(`[browser-a11y] no pages found in ${distRoot}`);
  process.exit(1);
}

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', `http://${HOST}`);
  const file = resolve(url.pathname);

  if (file === null) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('not found');
    return;
  }

  response.writeHead(200, {
    'cache-control': 'no-store',
    'content-type': MIME.get(extname(file)) ?? 'application/octet-stream',
  });
  createReadStream(file).pipe(response);
});

/**
 * @param {string} origin
 * @param {import('playwright').Page} page
 * @param {string} route
 */
async function open(origin, page, route) {
  await page.goto(`${origin}${route}`, { waitUntil: 'load' });
  // The appearance switch starts with an empty `title` in SSR; the theme fills it in a
  // `watchPostEffect`. A non-empty title therefore means Vue has mounted and the
  // handlers this gate exercises are attached.
  await page.waitForFunction(
    () => {
      const toggle = document.querySelector('.VPSwitchAppearance');
      return toggle !== null && (toggle.getAttribute('title') ?? '') !== '';
    },
    undefined,
    { timeout: 20_000 },
  );
}

/**
 * Waits until every Mermaid block on the page has settled for the wanted theme.
 *
 * A block that failed to parse settles as `error` too, so the wait ends and the explicit
 * check below reports it instead of timing out the whole browser gate.
 *
 * @param {import('playwright').Page} page
 * @param {string} theme
 */
async function waitForDiagrams(page, theme) {
  const count = await page.evaluate(
    () => document.querySelectorAll('.vp-doc div.language-mermaid').length,
  );
  if (count === 0) return;
  await page.waitForFunction(
    (expected) => {
      const blocks = [...document.querySelectorAll('.vp-doc div.language-mermaid')];
      return (
        blocks.length > 0 &&
        blocks.every((block) => {
          const state = block.getAttribute('data-aid-mermaid-state');
          return (
            state === 'error' ||
            (state === 'rendered' && block.getAttribute('data-aid-mermaid-theme') === expected)
          );
        })
      );
    },
    theme,
    { timeout: 30_000 },
  );
}

/**
 * Runs axe on the current page state and records blocking and advisory violations.
 *
 * @param {import('playwright').Page} page
 * @param {string} label
 * @param {string} theme
 */
async function auditPage(page, label, theme) {
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  let blocking = 0;
  for (const violation of violations) {
    const nodes = violation.nodes
      .slice(0, 3)
      .map((node) => describeNode(node))
      .join(' | ');
    const line = `${label} [${theme}] ${violation.id} (${violation.impact}, ${violation.nodes.length}x): ${violation.help} — ${nodes}`;

    if (violation.impact === 'serious' || violation.impact === 'critical') {
      blocking += 1;
      failures.push(line);
      console.error(`[browser-a11y] FAIL ${line}`);
    } else {
      advisories.push(line);
    }
  }

  console.log(
    `[browser-a11y] ${label} [${theme}]: ${blocking} blocking, ${violations.length - blocking} advisory`,
  );
}

/**
 * Checks that every Mermaid block rendered at its natural size with zoom controls rather
 * than staying raw code or being shrunk into the prose column.
 *
 * @param {import('playwright').Page} page
 * @param {string} label
 * @param {string} theme
 */
async function checkDiagrams(page, label, theme) {
  const diagrams = await page.evaluate(() =>
    [...document.querySelectorAll('.vp-doc div.language-mermaid')].map((block) => {
      const svg = block.querySelector('.aid-mermaid__diagram svg');
      const viewport = block.querySelector('.aid-mermaid__diagram');
      const viewBox = (svg?.getAttribute('viewBox') ?? '')
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      const rect = svg?.getBoundingClientRect();
      const viewportRect = viewport?.getBoundingClientRect();
      return {
        state: block.getAttribute('data-aid-mermaid-state'),
        waiting: block.classList.contains('aid-mermaid--waiting'),
        busy: block.getAttribute('aria-busy'),
        overflow: getComputedStyle(block).overflow,
        svg: svg !== null,
        sourceVisible: block.querySelector(':scope > pre')?.checkVisibility() ?? false,
        naturalWidth: viewBox.length === 4 && viewBox[2] > 0 ? viewBox[2] : 0,
        naturalHeight: viewBox.length === 4 && viewBox[3] > 0 ? viewBox[3] : 0,
        width: rect?.width ?? 0,
        height: rect?.height ?? 0,
        controls: block.querySelectorAll('.aid-mermaid__toolbar button').length,
        zoom: block.querySelector('.aid-mermaid__zoom')?.textContent?.trim() ?? '',
        overflows:
          viewportRect !== undefined && rect !== undefined
            ? rect.width > viewportRect.width + 1
            : false,
        scrollable: viewport !== null && viewport.scrollWidth > viewport.clientWidth + 1,
      };
    }),
  );
  for (const [index, diagram] of diagrams.entries()) {
    check(
      diagram.state === 'rendered' &&
        diagram.svg &&
        !diagram.waiting &&
        diagram.busy === null &&
        diagram.overflow === 'visible' &&
        !diagram.sourceVisible &&
        diagram.naturalWidth > 0 &&
        diagram.naturalHeight > 0 &&
        Math.abs(diagram.width - diagram.naturalWidth) <= 1 &&
        Math.abs(diagram.height - diagram.naturalHeight) <= 1 &&
        diagram.controls === 4 &&
        diagram.zoom === '100%' &&
        (!diagram.overflows || diagram.scrollable),
      `${label} [${theme}] renders Mermaid diagram ${index + 1} at natural size with zoom controls`,
      JSON.stringify(diagram),
    );
  }
}

/**
 * @param {import('playwright').Page} page
 * @returns {Promise<string>} a short description of the focused element.
 */
async function readFocus(page) {
  return page.evaluate(() => {
    const element = document.activeElement;
    if (element === null) return '<body>';
    const className = typeof element.className === 'string' ? element.className : '';
    return `${element.tagName.toLowerCase()}.${className} ${element.id}`.trim();
  });
}

/**
 * Drives the theme through its own control so `aria-checked` and the `dark` class stay
 * in sync; then waits for styles to settle before axe measures them.
 *
 * @param {import('playwright').Page} page
 * @param {'light' | 'dark'} theme
 */
async function setTheme(page, theme) {
  const wanted = theme === 'dark';
  const current = await page.evaluate(() => document.documentElement.classList.contains('dark'));

  if (current !== wanted) {
    await page.click('.VPSwitchAppearance');
    await page.waitForFunction(
      (dark) => document.documentElement.classList.contains('dark') === dark,
      wanted,
      { timeout: 5_000 },
    );
  }

  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(resolve);
        });
      }),
  );
}

/**
 * @param {string} origin
 * @param {import('playwright').Page} page
 */
async function keyboardChecks(origin, page) {
  await open(origin, page, BASE);

  await page.keyboard.press('Tab');
  const firstStop = await readFocus(page);
  check(firstStop.includes('VPSkipLink'), 'the first Tab stop is the skip link', firstStop);

  await page.keyboard.press('Enter');
  const afterSkip = await page.evaluate(() => document.activeElement?.id ?? '');
  check(afterSkip === 'VPContent', 'the skip link moves focus to the main content', afterSkip);

  const beforeToggle = await page.evaluate(() =>
    document.documentElement.classList.contains('dark'),
  );
  await page.click('.VPSwitchAppearance');
  await page.waitForFunction(
    (was) => document.documentElement.classList.contains('dark') !== was,
    beforeToggle,
    { timeout: 5_000 },
  );
  await page.click('.VPSwitchAppearance');
  await page.waitForFunction(
    (was) => document.documentElement.classList.contains('dark') === was,
    beforeToggle,
    { timeout: 5_000 },
  );
  check(true, 'the appearance switch toggles the theme in both directions');

  const searchChrome = await page.evaluate(() => {
    const button = document.querySelector('.DocSearch-Button');
    if (button === null) return null;
    return {
      keys: button.getAttribute('aria-keyshortcuts'),
      keysHidden: button.querySelector('.DocSearch-Button-Keys')?.getAttribute('aria-hidden'),
      label: button.getAttribute('aria-label'),
    };
  });
  check(searchChrome !== null, 'the search control is present');
  check(
    (searchChrome?.label ?? '').toLowerCase().startsWith('search'),
    'the search control name starts with its visible text',
    JSON.stringify(searchChrome?.label ?? null),
  );
  check(
    searchChrome?.keys === SEARCH_SHORTCUT,
    'the search control advertises its shortcut',
    JSON.stringify(searchChrome?.keys ?? null),
  );
  check(
    searchChrome?.keysHidden === 'true',
    'the shortcut keycaps are hidden from the accessible name',
    JSON.stringify(searchChrome?.keysHidden ?? null),
  );

  await page.click('.DocSearch-Button');
  await page.waitForSelector('.VPLocalSearchBox', { state: 'visible' });
  const inputFocused = await page.evaluate(() => {
    const element = document.activeElement;
    return element instanceof HTMLInputElement && element.type === 'search';
  });
  check(inputFocused, 'opening search moves focus into the dialog', await readFocus(page));

  await page.keyboard.type('retrieval');
  await page.waitForSelector('.VPLocalSearchBox .result', { state: 'visible', timeout: 20_000 });
  await page.keyboard.press('Escape');
  await page.waitForSelector('.VPLocalSearchBox', { state: 'detached' });
  await page.waitForFunction(
    () => document.activeElement?.classList.contains('DocSearch-Button'),
    undefined,
    {
      timeout: 5_000,
    },
  );
  check(true, 'closing search returns focus to the search control', await readFocus(page));

  await page.setViewportSize({ width: 390, height: 844 });
  await open(origin, page, BASE);

  await page.click('.VPNavBarHamburger');
  await page.waitForSelector('.VPNavScreen', { state: 'visible' });
  await page.waitForFunction(
    () => document.querySelector('.VPNavBarHamburger')?.getAttribute('aria-expanded') === 'true',
  );
  const focusInside = await page.evaluate(() => {
    const screen = document.querySelector('.VPNavScreen');
    return (
      screen !== null && document.activeElement !== null && screen.contains(document.activeElement)
    );
  });
  check(focusInside, 'opening the mobile navigation moves focus into it', await readFocus(page));

  for (let index = 0; index < 40; index += 1) await page.keyboard.press('Tab');
  const stillInside = await page.evaluate(() => {
    const screen = document.querySelector('.VPNavScreen');
    const toggle = document.querySelector('.VPNavBarHamburger');
    return (
      screen !== null &&
      (screen.contains(document.activeElement) || document.activeElement === toggle)
    );
  });
  check(stillInside, 'Tab stays inside the mobile navigation', await readFocus(page));

  await page.keyboard.press('Escape');
  await page.waitForSelector('.VPNavScreen', { state: 'detached' });
  await page.waitForFunction(
    () => {
      const toggle = document.querySelector('.VPNavBarHamburger');
      return toggle?.getAttribute('aria-expanded') === 'false' && document.activeElement === toggle;
    },
    undefined,
    { timeout: 5_000 },
  );
  check(true, 'Escape closes the mobile navigation and returns focus to its toggle');

  await page.setViewportSize({ width: 1280, height: 900 });
}

/**
 * Drives the Mermaid zoom controls and fullscreen viewer on the widest diagram in both
 * themes, including keyboard shortcuts, panning, focus trapping and axe inside the dialog.
 *
 * @param {string} origin
 * @param {import('playwright').Page} page
 */
async function diagramViewerChecks(origin, page) {
  const label = 'guide/improvement-loop.html';
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(origin, page, `${BASE}guide/improvement-loop`);

  for (const theme of ['light', 'dark']) {
    await setTheme(page, theme);
    await waitForDiagrams(page, theme);
    const block = page.locator('.vp-doc div.language-mermaid').first();
    const blockOutput = block.locator('.aid-mermaid__zoom');
    const blockSvgWidth = () =>
      block
        .locator('.aid-mermaid__diagram svg')
        .evaluate((svg) => svg.getBoundingClientRect().width);
    const naturalWidth = await block.locator('.aid-mermaid__diagram svg').evaluate((svg) => {
      const parts = (svg.getAttribute('viewBox') ?? '')
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      return parts.length === 4 ? parts[2] : 0;
    });

    const initialZoom = (await blockOutput.textContent())?.trim() ?? '';
    check(initialZoom === '100%', `${label} [${theme}] inline diagram starts at 100%`, initialZoom);

    await block.getByRole('button', { name: 'Zoom in diagram' }).click();
    const zoomedWidth = await blockSvgWidth();
    const zoomedText = (await blockOutput.textContent())?.trim() ?? '';
    check(
      zoomedText === '125%' && zoomedWidth > naturalWidth * 1.2,
      `${label} [${theme}] inline zoom in scales the diagram`,
      JSON.stringify({ zoomedText, naturalWidth, zoomedWidth }),
    );

    await block.getByRole('button', { name: 'Reset zoom to 100%' }).click();
    const resetWidth = await blockSvgWidth();
    const resetText = (await blockOutput.textContent())?.trim() ?? '';
    check(
      resetText === '100%' && Math.abs(resetWidth - naturalWidth) < 1,
      `${label} [${theme}] inline reset restores natural size`,
      JSON.stringify({ resetText, naturalWidth, resetWidth }),
    );

    await block.getByRole('button', { name: 'Zoom out diagram' }).click();
    const reducedWidth = await blockSvgWidth();
    const reducedText = (await blockOutput.textContent())?.trim() ?? '';
    check(
      reducedText === '80%' && reducedWidth < naturalWidth * 0.85,
      `${label} [${theme}] inline zoom out scales the diagram down`,
      JSON.stringify({ reducedText, naturalWidth, reducedWidth }),
    );
    await block.getByRole('button', { name: 'Reset zoom to 100%' }).click();

    await block.getByRole('button', { name: 'Zoom in diagram' }).focus();
    for (let index = 0; index < 12; index += 1) await page.keyboard.press('Enter');
    const inlineLimit = await page.evaluate(() => {
      const active = document.activeElement;
      const wrapper = document.querySelector('.vp-doc div.language-mermaid');
      return {
        zoom: wrapper?.querySelector('.aid-mermaid__zoom')?.textContent?.trim() ?? '',
        activeLabel: active instanceof HTMLElement ? active.getAttribute('aria-label') : null,
        ariaDisabled: active instanceof HTMLElement ? active.getAttribute('aria-disabled') : null,
      };
    });
    check(
      inlineLimit.zoom === '400%' &&
        inlineLimit.activeLabel === 'Zoom in diagram' &&
        inlineLimit.ariaDisabled === 'true',
      `${label} [${theme}] inline zoom limit keeps focus on the zoom button`,
      JSON.stringify(inlineLimit),
    );
    await page.keyboard.press('Tab');
    const afterLimitTab = await page.evaluate(() => {
      const active = document.activeElement;
      return active instanceof HTMLElement ? active.getAttribute('aria-label') : null;
    });
    check(
      afterLimitTab === 'Reset zoom to 100%',
      `${label} [${theme}] Tab leaves a limit-disabled inline zoom button normally`,
      String(afterLimitTab),
    );
    await block.getByRole('button', { name: 'Reset zoom to 100%' }).click();

    await block.getByRole('button', { name: 'Zoom out diagram' }).focus();
    for (let index = 0; index < 16; index += 1) await page.keyboard.press('Enter');
    const inlineMinimum = await page.evaluate(() => {
      const active = document.activeElement;
      const wrapper = document.querySelector('.vp-doc div.language-mermaid');
      return {
        zoom: wrapper?.querySelector('.aid-mermaid__zoom')?.textContent?.trim() ?? '',
        activeLabel: active instanceof HTMLElement ? active.getAttribute('aria-label') : null,
        ariaDisabled: active instanceof HTMLElement ? active.getAttribute('aria-disabled') : null,
      };
    });
    check(
      inlineMinimum.zoom === '5%' &&
        inlineMinimum.activeLabel === 'Zoom out diagram' &&
        inlineMinimum.ariaDisabled === 'true',
      `${label} [${theme}] inline minimum zoom clamps at 5% and keeps focus`,
      JSON.stringify(inlineMinimum),
    );
    await block.getByRole('button', { name: 'Reset zoom to 100%' }).click();

    const inlineScrollBefore = await block.locator('.aid-mermaid__diagram').evaluate((viewport) => {
      viewport.scrollLeft = 200;
      return viewport.scrollLeft;
    });

    const svgId = await block.locator('.aid-mermaid__diagram svg').getAttribute('id');
    await block.getByRole('button', { name: 'Expand diagram' }).click();
    const dialog = page.locator('dialog.aid-mermaid-viewer');
    await page.waitForSelector('dialog.aid-mermaid-viewer[open]');

    const opened = await page.evaluate((expectedId) => {
      const dialog = document.querySelector('dialog.aid-mermaid-viewer');
      if (!(dialog instanceof HTMLDialogElement)) return null;
      const title = document.getElementById(dialog.getAttribute('aria-labelledby') ?? '');
      const active = document.activeElement;
      return {
        open: dialog.open,
        modal: dialog.matches(':modal'),
        title: title?.textContent?.trim() ?? '',
        focusInside: dialog.contains(active),
        activeLabel: active instanceof HTMLElement ? active.getAttribute('aria-label') : null,
        svgInDialog: dialog.querySelectorAll('.aid-mermaid__stage svg').length,
        inlineSvg: document.querySelectorAll('.vp-doc .aid-mermaid__diagram svg').length,
        matchingSvgIds: [...document.querySelectorAll('svg')].filter((svg) => svg.id === expectedId)
          .length,
      };
    }, svgId);
    check(
      opened?.open &&
        opened.modal &&
        opened.title === 'Diagram viewer' &&
        opened.focusInside &&
        opened.activeLabel === 'Diagram canvas',
      `${label} [${theme}] Expand opens the modal Diagram viewer and focuses its canvas`,
      JSON.stringify(opened),
    );
    check(
      opened?.svgInDialog === 1 && opened.inlineSvg === 0 && opened.matchingSvgIds === 1,
      `${label} [${theme}] fullscreen viewer moves the SVG without duplicating ids`,
      JSON.stringify(opened),
    );

    await auditPage(page, `${label} diagram viewer`, theme);

    const dialogOutput = dialog.locator('.aid-mermaid__zoom');
    const dialogSvgWidth = () =>
      dialog
        .locator('.aid-mermaid__stage svg')
        .evaluate((svg) => svg.getBoundingClientRect().width);
    const openZoom = (await dialogOutput.textContent())?.trim() ?? '';
    const openWidth = await dialogSvgWidth();
    check(
      openZoom === '100%' && Math.abs(openWidth - naturalWidth) < 1,
      `${label} [${theme}] fullscreen viewer opens at readable size`,
      JSON.stringify({ openZoom, naturalWidth, openWidth }),
    );

    await dialog.getByRole('button', { name: 'Zoom in diagram' }).click();
    const dialogZoomedText = (await dialogOutput.textContent())?.trim() ?? '';
    const dialogZoomedWidth = await dialogSvgWidth();
    check(
      dialogZoomedText === '125%' && dialogZoomedWidth > naturalWidth * 1.2,
      `${label} [${theme}] fullscreen zoom button scales the diagram`,
      JSON.stringify({ dialogZoomedText, naturalWidth, dialogZoomedWidth }),
    );

    await dialog.getByRole('button', { name: 'Fit diagram to view' }).click();
    const fitState = await page.evaluate(() => {
      const dialog = document.querySelector('dialog.aid-mermaid-viewer');
      const canvas = dialog?.querySelector('.aid-mermaid-viewer__canvas');
      const svg = dialog?.querySelector('.aid-mermaid__stage svg');
      const stage = svg?.closest('.aid-mermaid__stage');
      if (!(canvas instanceof HTMLElement) || !(svg instanceof SVGSVGElement)) return null;
      const rect = svg.getBoundingClientRect();
      const viewBox = (svg.getAttribute('viewBox') ?? '')
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      const padding = (style, left, right) =>
        (Number.parseFloat(style?.[left] ?? '') || 0) +
        (Number.parseFloat(style?.[right] ?? '') || 0);
      const canvasStyle = getComputedStyle(canvas);
      const stageStyle = stage === null ? null : getComputedStyle(stage);
      const availableWidth = Math.max(
        1,
        canvas.clientWidth -
          padding(canvasStyle, 'paddingLeft', 'paddingRight') -
          padding(stageStyle, 'paddingLeft', 'paddingRight'),
      );
      const availableHeight = Math.max(
        1,
        canvas.clientHeight -
          padding(canvasStyle, 'paddingTop', 'paddingBottom') -
          padding(stageStyle, 'paddingTop', 'paddingBottom'),
      );
      const naturalWidth = viewBox.length === 4 ? viewBox[2] : 0;
      const naturalHeight = viewBox.length === 4 ? viewBox[3] : 0;
      const expected =
        naturalWidth > 0 && naturalHeight > 0
          ? Math.min(1, availableWidth / naturalWidth, availableHeight / naturalHeight)
          : 0;
      return {
        zoom: dialog?.querySelector('.aid-mermaid__zoom')?.textContent?.trim() ?? '',
        expectedZoom: `${Math.round(expected * 100)}%`,
        expectedWidth: naturalWidth * expected,
        canvasWidth: canvas.clientWidth,
        canvasHeight: canvas.clientHeight,
        scrollWidth: canvas.scrollWidth,
        scrollHeight: canvas.scrollHeight,
        svgWidth: rect.width,
        svgHeight: rect.height,
      };
    });
    check(
      fitState !== null &&
        fitState.zoom === fitState.expectedZoom &&
        Math.abs(fitState.svgWidth - fitState.expectedWidth) <= 1 &&
        fitState.svgWidth <= fitState.canvasWidth &&
        fitState.svgHeight <= fitState.canvasHeight &&
        fitState.scrollWidth <= fitState.canvasWidth + 1 &&
        fitState.scrollHeight <= fitState.canvasHeight + 1,
      `${label} [${theme}] Fit shows the whole diagram at its computed fit scale`,
      JSON.stringify(fitState),
    );

    await dialog.getByRole('button', { name: 'Reset zoom to 100%' }).click();
    const dialogResetText = (await dialogOutput.textContent())?.trim() ?? '';
    const dialogResetWidth = await dialogSvgWidth();
    check(
      dialogResetText === '100%' && Math.abs(dialogResetWidth - naturalWidth) < 1,
      `${label} [${theme}] fullscreen reset restores natural size`,
      JSON.stringify({ dialogResetText, naturalWidth, dialogResetWidth }),
    );

    await dialog.getByRole('button', { name: 'Zoom in diagram' }).focus();
    for (let index = 0; index < 12; index += 1) await page.keyboard.press('Enter');
    const modalLimit = await page.evaluate(() => {
      const dialog = document.querySelector('dialog.aid-mermaid-viewer');
      const active = document.activeElement;
      return {
        zoom: dialog?.querySelector('.aid-mermaid__zoom')?.textContent?.trim() ?? '',
        activeLabel: active instanceof HTMLElement ? active.getAttribute('aria-label') : null,
        ariaDisabled: active instanceof HTMLElement ? active.getAttribute('aria-disabled') : null,
      };
    });
    check(
      modalLimit.zoom === '400%' &&
        modalLimit.activeLabel === 'Zoom in diagram' &&
        modalLimit.ariaDisabled === 'true',
      `${label} [${theme}] fullscreen zoom limit keeps focus on the zoom button`,
      JSON.stringify(modalLimit),
    );
    await dialog.getByRole('button', { name: 'Reset zoom to 100%' }).click();

    const canvas = dialog.locator('.aid-mermaid-viewer__canvas');
    await canvas.focus();
    await page.keyboard.press('=');
    const plusText = (await dialogOutput.textContent())?.trim() ?? '';
    await page.keyboard.press('-');
    await page.keyboard.press('-');
    const minusText = (await dialogOutput.textContent())?.trim() ?? '';
    await page.keyboard.press('0');
    const zeroText = (await dialogOutput.textContent())?.trim() ?? '';
    check(
      plusText === '125%' && minusText === '80%' && zeroText === '100%',
      `${label} [${theme}] keyboard shortcuts zoom and reset the viewer`,
      JSON.stringify({ plusText, minusText, zeroText }),
    );

    await canvas.focus();
    await page.keyboard.press(SEARCH_SHORTCUT);
    await page.keyboard.press('/');
    await page.waitForTimeout(100);
    const shortcutState = await page.evaluate(() => {
      const dialog = document.querySelector('dialog.aid-mermaid-viewer');
      return {
        open: dialog instanceof HTMLDialogElement && dialog.open,
        searchMounted: document.querySelector('.VPLocalSearchBox') !== null,
      };
    });
    check(
      shortcutState.open && !shortcutState.searchMounted,
      `${label} [${theme}] modal viewer keeps VitePress search shortcuts inactive`,
      JSON.stringify(shortcutState),
    );
    await canvas.evaluate((element) => {
      element.scrollLeft = 0;
      element.scrollTop = 0;
    });
    await canvas.focus();
    await page.keyboard.press('ArrowRight');
    const arrowPanned = await canvas.evaluate((element) => element.scrollLeft);
    check(arrowPanned > 0, `${label} [${theme}] arrow keys pan the diagram`, String(arrowPanned));

    await canvas.evaluate((element) => {
      element.scrollLeft = 0;
      element.scrollTop = 0;
    });
    const box = await canvas.boundingBox();
    if (box !== null) {
      const startX = box.x + box.width - 120;
      const startY = box.y + Math.min(box.height / 2, 180);
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(startX - 200, startY, { steps: 5 });
      await page.mouse.up();
    }
    const panned = await canvas.evaluate((element) => element.scrollLeft);
    check(
      Math.abs(panned - 200) <= 10,
      `${label} [${theme}] dragging pans the zoomed diagram`,
      String(panned),
    );

    await canvas.focus();
    for (let index = 0; index < 20; index += 1) await page.keyboard.press('Tab');
    const trapped = await page.evaluate(() => {
      const dialog = document.querySelector('dialog.aid-mermaid-viewer');
      return dialog instanceof HTMLDialogElement && dialog.contains(document.activeElement);
    });
    check(
      trapped,
      `${label} [${theme}] Tab stays inside the fullscreen diagram viewer`,
      await readFocus(page),
    );

    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () => {
        const dialog = document.querySelector('dialog.aid-mermaid-viewer');
        return !(dialog instanceof HTMLDialogElement) || !dialog.open;
      },
      undefined,
      { timeout: 5_000 },
    );
    const closed = await page.evaluate(() => {
      const dialog = document.querySelector('dialog.aid-mermaid-viewer');
      const active = document.activeElement;
      return {
        open: dialog instanceof HTMLDialogElement && dialog.open,
        inlineSvg: document.querySelectorAll('.vp-doc .aid-mermaid__diagram svg').length,
        dialogSvg: dialog?.querySelectorAll('.aid-mermaid__stage svg').length ?? 0,
        focusOnExpand:
          active instanceof HTMLElement && active.getAttribute('aria-label') === 'Expand diagram',
        inlineScroll:
          document.querySelector('.vp-doc div.language-mermaid .aid-mermaid__diagram')
            ?.scrollLeft ?? -1,
      };
    });
    check(
      !closed.open &&
        closed.inlineSvg === 1 &&
        closed.dialogSvg === 0 &&
        closed.focusOnExpand &&
        Math.abs(closed.inlineScroll - inlineScrollBefore) <= 1,
      `${label} [${theme}] Escape closes the viewer, restores the inline diagram, scroll and focus`,
      JSON.stringify({ ...closed, inlineScrollBefore }),
    );

    if (theme === 'light') {
      await block.getByRole('button', { name: 'Expand diagram' }).click();
      await page.waitForSelector('dialog.aid-mermaid-viewer[open]');
      await dialog.getByRole('button', { name: 'Close diagram viewer' }).click();
      await page.waitForFunction(
        () => {
          const dialog = document.querySelector('dialog.aid-mermaid-viewer');
          return !(dialog instanceof HTMLDialogElement) || !dialog.open;
        },
        undefined,
        { timeout: 5_000 },
      );
      const closedByButton = await page.evaluate(() => {
        const active = document.activeElement;
        return (
          active instanceof HTMLElement && active.getAttribute('aria-label') === 'Expand diagram'
        );
      });
      check(
        closedByButton,
        `${label} [${theme}] Close button closes the viewer and returns focus`,
        await readFocus(page),
      );
    }
  }
}

/**
 * Exercises several diagrams on one page: an empty fence, an invalid fence and a second
 * valid diagram. This covers fallback states, per-diagram state isolation, the shared
 * fullscreen viewer and closing it when the theme changes.
 *
 * @param {string} origin
 * @param {import('playwright').BrowserContext} context
 */
async function diagramFixtureChecks(origin, context) {
  const label = 'guide/improvement-loop.html fixture';
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(origin, page, `${BASE}guide/improvement-loop`);
    await setTheme(page, 'light');
    await waitForDiagrams(page, 'light');

    await page.evaluate(() => {
      const doc = document.querySelector('.vp-doc');
      if (doc === null) throw new Error('missing .vp-doc');
      const add = (source) => {
        const wrapper = document.createElement('div');
        wrapper.className = 'language-mermaid vp-adaptive-theme';
        const lang = document.createElement('span');
        lang.className = 'lang';
        lang.textContent = 'mermaid';
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = source;
        pre.append(code);
        wrapper.append(lang, pre);
        doc.append(wrapper);
      };
      add('flowchart LR\n  X[Start] --> Y[End]');
      add('');
      add('flowchart TD\n  A -->');
    });

    await setTheme(page, 'dark');
    await waitForDiagrams(page, 'dark');

    const fixture = await page.evaluate(() => {
      const blocks = [...document.querySelectorAll('.vp-doc div.language-mermaid')];
      return blocks.map((block) => {
        const pre = block.querySelector(':scope > pre');
        const notice = block.querySelector('.aid-mermaid__error');
        const diagram = block.querySelector('.aid-mermaid__diagram');
        return {
          state: block.getAttribute('data-aid-mermaid-state'),
          waiting: block.classList.contains('aid-mermaid--waiting'),
          busy: block.getAttribute('aria-busy'),
          sourceDisplay: pre === null ? null : getComputedStyle(pre).display,
          notice: notice?.textContent?.trim() ?? '',
          svg: block.querySelector('.aid-mermaid__diagram svg') !== null,
          controls: block.querySelectorAll('.aid-mermaid__toolbar button').length,
          diagramDisplay: diagram === null ? null : getComputedStyle(diagram).display,
        };
      });
    });
    check(
      fixture.length === 4,
      `${label} finds the docs diagram and three added fixtures`,
      String(fixture.length),
    );
    check(
      fixture[0]?.state === 'rendered' &&
        fixture[1]?.state === 'rendered' &&
        fixture[1]?.svg &&
        fixture[1]?.controls === 4 &&
        fixture[1]?.waiting === false &&
        fixture[1]?.busy === null,
      `${label} renders a second valid diagram with controls`,
      JSON.stringify({ first: fixture[0], second: fixture[1] }),
    );
    check(
      fixture[2]?.state === 'error' &&
        fixture[2]?.waiting === false &&
        fixture[2]?.busy === null &&
        fixture[2]?.sourceDisplay === 'block' &&
        fixture[2]?.diagramDisplay === null &&
        fixture[2]?.notice.includes('no Mermaid source'),
      `${label} reveals an empty Mermaid fence with a notice instead of a spinner`,
      JSON.stringify(fixture[2]),
    );
    check(
      fixture[3]?.state === 'error' &&
        fixture[3]?.waiting === false &&
        fixture[3]?.busy === null &&
        fixture[3]?.sourceDisplay === 'block' &&
        fixture[3]?.diagramDisplay === null &&
        fixture[3]?.notice.includes('could not be rendered'),
      `${label} falls back to the source for an invalid Mermaid fence`,
      JSON.stringify(fixture[3]),
    );

    const blocks = page.locator('.vp-doc div.language-mermaid');
    const first = blocks.nth(0);
    const second = blocks.nth(1);
    const svgWidth = (block) =>
      block
        .locator('.aid-mermaid__diagram svg')
        .evaluate((svg) => svg.getBoundingClientRect().width);
    const firstId = await first.locator('.aid-mermaid__diagram svg').getAttribute('id');
    const secondId = await second.locator('.aid-mermaid__diagram svg').getAttribute('id');
    const secondWidthBefore = await svgWidth(second);

    await first.getByRole('button', { name: 'Zoom in diagram' }).click();
    const secondWidthAfter = await svgWidth(second);
    const secondZoom = (await second.locator('.aid-mermaid__zoom').textContent())?.trim() ?? '';
    check(
      secondZoom === '100%' && Math.abs(secondWidthAfter - secondWidthBefore) < 0.5,
      `${label} keeps inline zoom state isolated per diagram`,
      JSON.stringify({ secondZoom, secondWidthBefore, secondWidthAfter }),
    );
    await first.getByRole('button', { name: 'Reset zoom to 100%' }).click();

    const expandedState = await page.evaluate(() => ({
      expands: [
        ...document.querySelectorAll(
          '.vp-doc div.language-mermaid button[aria-label="Expand diagram"]',
        ),
      ].map((button) => button.getAttribute('aria-expanded')),
    }));
    check(
      expandedState.expands.length === 2 &&
        expandedState.expands.every((value) => value === 'false'),
      `${label} starts with both valid diagrams' Expand buttons collapsed`,
      JSON.stringify(expandedState),
    );

    await first.getByRole('button', { name: 'Expand diagram' }).click();
    await page.waitForSelector('dialog.aid-mermaid-viewer[open]');
    const firstOpen = await page.evaluate(() => {
      const dialog = document.querySelector('dialog.aid-mermaid-viewer');
      const blocks = [...document.querySelectorAll('.vp-doc div.language-mermaid')];
      return {
        dialogSvg: dialog?.querySelector('.aid-mermaid__stage svg')?.id ?? null,
        secondInlineSvg: blocks[1]?.querySelector('.aid-mermaid__diagram svg')?.id ?? null,
        firstExpanded:
          blocks[0]
            ?.querySelector('button[aria-label="Expand diagram"]')
            ?.getAttribute('aria-expanded') ?? null,
        secondExpanded:
          blocks[1]
            ?.querySelector('button[aria-label="Expand diagram"]')
            ?.getAttribute('aria-expanded') ?? null,
      };
    });
    check(
      firstOpen.dialogSvg === firstId &&
        firstOpen.secondInlineSvg === secondId &&
        firstOpen.firstExpanded === 'true' &&
        firstOpen.secondExpanded === 'false',
      `${label} moves only the requested diagram into the shared viewer`,
      JSON.stringify({ firstId, secondId, firstOpen }),
    );

    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () => {
        const dialog = document.querySelector('dialog.aid-mermaid-viewer');
        return !(dialog instanceof HTMLDialogElement) || !dialog.open;
      },
      undefined,
      { timeout: 5_000 },
    );
    const firstClosed = await page.evaluate(() => {
      const blocks = [...document.querySelectorAll('.vp-doc div.language-mermaid')];
      const active = document.activeElement;
      const firstExpand = blocks[0]?.querySelector('button[aria-label="Expand diagram"]');
      const secondExpand = blocks[1]?.querySelector('button[aria-label="Expand diagram"]');
      return {
        firstInlineSvg: blocks[0]?.querySelector('.aid-mermaid__diagram svg')?.id ?? null,
        focusOnFirst: active === firstExpand,
        firstExpanded: firstExpand?.getAttribute('aria-expanded') ?? null,
        secondExpanded: secondExpand?.getAttribute('aria-expanded') ?? null,
      };
    });
    check(
      firstClosed.firstInlineSvg === firstId &&
        firstClosed.focusOnFirst &&
        firstClosed.firstExpanded === 'false' &&
        firstClosed.secondExpanded === 'false',
      `${label} restores the diagram and focus to the Expand button that opened it`,
      JSON.stringify({ firstId, firstClosed }),
    );

    const secondNaturalWidth = await second.locator('.aid-mermaid__diagram svg').evaluate((svg) => {
      const parts = (svg.getAttribute('viewBox') ?? '')
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      return parts.length === 4 ? parts[2] : 0;
    });
    await second.getByRole('button', { name: 'Expand diagram' }).click();
    await page.waitForSelector('dialog.aid-mermaid-viewer[open]');
    const dialog = page.locator('dialog.aid-mermaid-viewer');
    await dialog.getByRole('button', { name: 'Fit diagram to view' }).click();
    const smallFit = await page.evaluate(() => {
      const dialog = document.querySelector('dialog.aid-mermaid-viewer');
      const svg = dialog?.querySelector('.aid-mermaid__stage svg');
      const rect = svg?.getBoundingClientRect();
      return {
        zoom: dialog?.querySelector('.aid-mermaid__zoom')?.textContent?.trim() ?? '',
        width: rect?.width ?? 0,
        svgId: svg?.id ?? null,
      };
    });
    check(
      smallFit.zoom === '100%' &&
        Math.abs(smallFit.width - secondNaturalWidth) <= 1 &&
        smallFit.svgId === secondId,
      `${label} Fit caps a small diagram at 100%`,
      JSON.stringify({ secondNaturalWidth, secondId, smallFit }),
    );
    await dialog.getByRole('button', { name: 'Close diagram viewer' }).click();
    await page.waitForFunction(
      () => {
        const dialog = document.querySelector('dialog.aid-mermaid-viewer');
        return !(dialog instanceof HTMLDialogElement) || !dialog.open;
      },
      undefined,
      { timeout: 5_000 },
    );
    const secondClosed = await page.evaluate(() => {
      const blocks = [...document.querySelectorAll('.vp-doc div.language-mermaid')];
      const active = document.activeElement;
      const secondExpand = blocks[1]?.querySelector('button[aria-label="Expand diagram"]');
      return {
        secondInlineSvg: blocks[1]?.querySelector('.aid-mermaid__diagram svg')?.id ?? null,
        focusOnSecond: active === secondExpand,
        secondExpanded: secondExpand?.getAttribute('aria-expanded') ?? null,
      };
    });
    check(
      secondClosed.secondInlineSvg === secondId &&
        secondClosed.focusOnSecond &&
        secondClosed.secondExpanded === 'false',
      `${label} Close restores the second diagram and its own Expand button`,
      JSON.stringify({ secondId, secondClosed }),
    );

    await first.getByRole('button', { name: 'Expand diagram' }).click();
    await page.waitForSelector('dialog.aid-mermaid-viewer[open]');
    await page.evaluate(() => {
      const toggles = [...document.querySelectorAll('.VPSwitchAppearance')];
      const visible = toggles.find((toggle) => toggle.getBoundingClientRect().width > 0);
      (visible ?? toggles[0])?.click();
    });
    await page.waitForFunction(
      () => {
        const dialog = document.querySelector('dialog.aid-mermaid-viewer');
        return (
          !document.documentElement.classList.contains('dark') &&
          !(dialog instanceof HTMLDialogElement && dialog.open)
        );
      },
      undefined,
      { timeout: 5_000 },
    );
    await waitForDiagrams(page, 'light');
    const afterThemeChange = await page.evaluate(() => {
      const dialog = document.querySelector('dialog.aid-mermaid-viewer');
      const blocks = [...document.querySelectorAll('.vp-doc div.language-mermaid')];
      const firstExpand = blocks[0]?.querySelector('button[aria-label="Expand diagram"]');
      return {
        dialogOpen: dialog instanceof HTMLDialogElement && dialog.open,
        htmlOverflow: document.documentElement.style.overflow,
        bodyOverflow: document.body.style.overflow,
        firstInlineSvg: blocks[0]?.querySelector('.aid-mermaid__diagram svg') !== null,
        firstExpanded: firstExpand?.getAttribute('aria-expanded') ?? null,
        firstState: blocks[0]?.getAttribute('data-aid-mermaid-state') ?? null,
        firstTheme: blocks[0]?.getAttribute('data-aid-mermaid-theme') ?? null,
      };
    });
    check(
      !afterThemeChange.dialogOpen &&
        afterThemeChange.htmlOverflow !== 'hidden' &&
        afterThemeChange.bodyOverflow !== 'hidden' &&
        afterThemeChange.firstInlineSvg &&
        afterThemeChange.firstExpanded === 'false' &&
        afterThemeChange.firstState === 'rendered' &&
        afterThemeChange.firstTheme === 'light',
      `${label} a theme change closes the open viewer and restores scroll and state`,
      JSON.stringify(afterThemeChange),
    );
  } finally {
    await page.close();
  }
}

/**
 * Matches the lazy chunk that loads Mermaid.
 *
 * Rollup names a chunk after its entry module, and Mermaid's entry stopped being
 * `mermaid.*.js` in v13: its `dist/index.js` now lands in an `index-*.js` chunk named like
 * VitePress's own. Identify the chunk by the public API it carries, not by its name.
 *
 * @returns {RegExp}
 */
function mermaidChunkPattern() {
  const chunksDir = join(distRoot, 'assets', 'chunks');
  const entry = readdirSync(chunksDir).find((name) => {
    if (!name.endsWith('.js')) return false;
    return readFileSync(join(chunksDir, name), 'utf8').includes('getRegisteredDiagramsMetadata');
  });
  if (entry === undefined) {
    throw new Error('the built site has no chunk that loads Mermaid');
  }
  return new RegExp(`/assets/chunks/${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
}

/**
 * Verifies the Mermaid source never flashes while the lazy chunk loads, and that a failed
 * chunk load reveals the source fallback with its notice.
 *
 * @param {string} origin
 * @param {import('playwright').BrowserContext} context
 */
async function diagramLoadingChecks(origin, context) {
  const mermaidChunk = mermaidChunkPattern();
  const slowPage = await context.newPage();
  let releaseChunk = () => {};
  const chunkGate = new Promise((resolve) => {
    releaseChunk = resolve;
  });
  await slowPage.route(mermaidChunk, async (route) => {
    await chunkGate;
    await route.continue();
  });
  try {
    await open(origin, slowPage, `${BASE}guide/improvement-loop`);
    await slowPage.waitForFunction(
      () => document.querySelector('.vp-doc div.language-mermaid.aid-mermaid--waiting') !== null,
      undefined,
      { timeout: 10_000 },
    );
    const loading = await slowPage.evaluate(() => {
      const wrapper = document.querySelector('.vp-doc div.language-mermaid');
      const pre = wrapper?.querySelector(':scope > pre');
      const spinner = wrapper === null ? null : getComputedStyle(wrapper, '::before');
      return {
        sourceVisible: pre?.checkVisibility() ?? false,
        waiting: wrapper?.classList.contains('aid-mermaid--waiting') ?? false,
        busy: wrapper?.getAttribute('aria-busy') ?? null,
        display: wrapper === null ? '' : getComputedStyle(wrapper).display,
        spinner: spinner?.content ?? '',
      };
    });
    check(
      !loading.sourceVisible &&
        loading.waiting &&
        loading.busy === 'true' &&
        loading.display === 'flex' &&
        loading.spinner !== 'none',
      'Mermaid source stays hidden behind the loading placeholder while its chunk loads',
      JSON.stringify(loading),
    );
  } finally {
    releaseChunk();
  }
  try {
    const dark = await slowPage.evaluate(() => document.documentElement.classList.contains('dark'));
    await waitForDiagrams(slowPage, dark ? 'dark' : 'light');
    const rendered = await slowPage.evaluate(() => {
      const wrapper = document.querySelector('.vp-doc div.language-mermaid');
      return {
        waiting: wrapper?.classList.contains('aid-mermaid--waiting') ?? true,
        busy: wrapper === null ? 'missing-wrapper' : wrapper.getAttribute('aria-busy'),
        sourceVisible: wrapper?.querySelector(':scope > pre')?.checkVisibility() ?? true,
      };
    });
    check(
      !rendered.waiting && rendered.busy === null && !rendered.sourceVisible,
      'Mermaid clears the loading state after the diagram renders',
      JSON.stringify(rendered),
    );
  } finally {
    await slowPage.close();
  }

  const failingPage = await context.newPage();
  await failingPage.route(mermaidChunk, (route) => route.abort());
  try {
    await open(origin, failingPage, `${BASE}guide/improvement-loop`);
    await failingPage.waitForFunction(
      () =>
        document.querySelector('.vp-doc div.language-mermaid[data-aid-mermaid-state="error"]') !==
        null,
      undefined,
      { timeout: 15_000 },
    );
    const failed = await failingPage.evaluate(() => {
      const wrapper = document.querySelector('.vp-doc div.language-mermaid');
      const notice = wrapper?.querySelector('.aid-mermaid__error');
      return {
        sourceVisible: wrapper?.querySelector(':scope > pre')?.checkVisibility() ?? false,
        notice: notice?.textContent?.trim() ?? '',
        waiting: wrapper?.classList.contains('aid-mermaid--waiting') ?? true,
        busy: wrapper === null ? 'missing-wrapper' : wrapper.getAttribute('aria-busy'),
      };
    });
    check(
      failed.sourceVisible &&
        failed.notice.includes('could not be rendered') &&
        !failed.waiting &&
        failed.busy === null,
      'a failed Mermaid load reveals the source fallback and notice',
      JSON.stringify(failed),
    );
  } finally {
    await failingPage.close();
  }

  const browser = context.browser();
  if (browser !== null) {
    const noScriptContext = await browser.newContext({
      colorScheme: 'light',
      javaScriptEnabled: false,
    });
    try {
      const noScriptPage = await noScriptContext.newPage();
      await noScriptPage.goto(`${origin}${BASE}guide/improvement-loop`, { waitUntil: 'load' });
      const noScript = await noScriptPage.evaluate(() => {
        const wrapper = document.querySelector('.vp-doc div.language-mermaid');
        const pre = wrapper?.querySelector(':scope > pre');
        return {
          wrapper: wrapper !== null,
          sourceVisible: pre?.checkVisibility() ?? false,
          spinner: wrapper === null ? '' : getComputedStyle(wrapper, '::before').display,
        };
      });
      check(
        noScript.wrapper && noScript.sourceVisible && noScript.spinner === 'none',
        'Mermaid source stays readable when JavaScript is disabled',
        JSON.stringify(noScript),
      );
    } finally {
      await noScriptContext.close();
    }
  }
}

let browser;

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, resolve);
  });

  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('server has no port');
  const origin = `http://${HOST}:${address.port}`;

  const channel = process.env.A11Y_BROWSER_CHANNEL;
  browser = await chromium.launch({
    headless: true,
    ...(channel === undefined || channel === '' ? {} : { channel }),
  });

  const context = await browser.newContext({
    colorScheme: 'light',
    reducedMotion: 'reduce',
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();

  for (const { label, route } of pages) {
    await open(origin, page, route);

    for (const theme of ['light', 'dark']) {
      await setTheme(page, theme);
      await waitForDiagrams(page, theme);
      await checkDiagrams(page, label, theme);
      await auditPage(page, label, theme);
    }
  }

  await diagramViewerChecks(origin, page);
  await diagramFixtureChecks(origin, context);
  await diagramLoadingChecks(origin, context);
  await page.setViewportSize({ width: 1280, height: 900 });
  await keyboardChecks(origin, page);

  await context.close();
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}

if (advisories.length > 0) {
  console.log(`[browser-a11y] ${advisories.length} advisory violation(s):`);
  for (const line of advisories) console.log(`  - ${line}`);
}

if (failures.length > 0) {
  console.error(`[browser-a11y] ${failures.length} failure(s) across ${pages.length} page(s)`);
  process.exitCode = 1;
} else {
  console.log(`[browser-a11y] ${pages.length} page(s) clean in light and dark`);
}
