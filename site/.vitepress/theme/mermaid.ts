/**
 * Client-side rendering for fenced `mermaid` blocks in the documentation.
 *
 * VitePress has no Mermaid renderer of its own, so a ```mermaid fence used to arrive as
 * a plain highlighted code block. This module finds those blocks after hydration, lazily
 * loads Mermaid (so pages without diagrams do not pay for the chunk), and replaces the
 * diagram wrapper's visible source with the rendered SVG. The original `<pre>` stays in
 * the DOM as a fallback: if the chunk fails to load or a diagram is invalid, the reader
 * still has the source instead of an empty box.
 *
 * The theme is part of the render rather than a CSS filter: Mermaid bakes colours into
 * the SVG, so the VitePress appearance switch re-renders every diagram on the page.
 */

import { nextTick } from 'vue';

const SELECTOR = '.vp-doc div.language-mermaid';
const DIAGRAM_CLASS = 'aid-mermaid__diagram';
const ERROR_CLASS = 'aid-mermaid__error';

type MermaidApi = typeof import('mermaid').default;
type Appearance = 'light' | 'dark';
type MermaidTheme = 'default' | 'dark';

let nextRenderId = 0;

async function loadMermaid(): Promise<MermaidApi> {
  const module = await import('mermaid');
  return module.default;
}

function currentAppearance(): Appearance {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

function mermaidTheme(appearance: Appearance): MermaidTheme {
  return appearance === 'dark' ? 'dark' : 'default';
}

/**
 * The source text of a VitePress code block.
 *
 * Shiki emits one `<span class="line">` per source line, separated by newline text nodes
 * in the HTML, so `textContent` reconstructs the Markdown fence's content without
 * reading the rendered spans. The trailing newline is what a fenced block always carries,
 * not part of the diagram, so it is trimmed.
 */
function sourceOf(wrapper: Element): string | undefined {
  const code = wrapper.querySelector(':scope > pre > code');
  if (code === null) return undefined;
  return (code.textContent ?? '').replace(/\n$/, '');
}

function diagramOf(wrapper: Element): HTMLElement {
  const existing = wrapper.querySelector<HTMLElement>(`:scope > .${DIAGRAM_CLASS}`);
  if (existing !== null) return existing;
  const diagram = document.createElement('div');
  diagram.className = DIAGRAM_CLASS;
  wrapper.append(diagram);
  return diagram;
}

function renderError(wrapper: Element, diagram: HTMLElement): void {
  diagram.replaceChildren();
  let notice = wrapper.querySelector<HTMLElement>(`:scope > .${ERROR_CLASS}`);
  if (notice === null) {
    notice = document.createElement('p');
    notice.className = ERROR_CLASS;
    notice.setAttribute('role', 'status');
    wrapper.append(notice);
  }
  notice.textContent = 'This diagram could not be rendered. Its source is shown below.';
  wrapper.setAttribute('data-aid-mermaid-state', 'error');
}

export interface MermaidInstaller {
  /** Re-scan the document after a route change. */
  refresh: () => void;
  /** Stop observing theme and DOM changes. */
  uninstall: () => void;
}

/**
 * Installs Mermaid rendering for the current document and returns its controls.
 *
 * The returned function stops the theme observer; route changes are reported by the
 * layout through `refresh`, because VitePress updates the page content in place without
 * remounting the layout.
 */
export function installMermaid(): MermaidInstaller {
  let disposed = false;
  let scheduled = false;
  let revision = 0;
  let mermaid: MermaidApi | undefined;

  async function renderAll(appearance: Appearance, isCurrent: () => boolean): Promise<void> {
    if (mermaid === undefined) return;
    const theme = mermaidTheme(appearance);
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme,
      suppressErrorRendering: true,
      // Mermaid's dark edge-label text is #cccccc on #585858 (4.43:1, below WCAG AA).
      // A darker label chip keeps the theme's foreground and clears the contrast gate.
      ...(appearance === 'dark' ? { themeVariables: { edgeLabelBackground: '#3b3b40' } } : {}),
    });

    for (const wrapper of document.querySelectorAll<HTMLElement>(SELECTOR)) {
      const source = sourceOf(wrapper);
      if (source === undefined || source.trim() === '') continue;
      if (
        wrapper.getAttribute('data-aid-mermaid-state') === 'rendered' &&
        wrapper.getAttribute('data-aid-mermaid-theme') === appearance
      ) {
        continue;
      }

      wrapper.classList.add('aid-mermaid');
      wrapper.setAttribute('data-aid-mermaid-state', 'pending');
      wrapper.setAttribute('data-aid-mermaid-theme', appearance);
      const diagram = diagramOf(wrapper);
      nextRenderId += 1;
      const id = `aid-mermaid-${nextRenderId}`;
      try {
        await mermaid.parse(source);
        const { svg, bindFunctions } = await mermaid.render(id, source);
        if (!isCurrent()) return;
        // Parse the rendered SVG in an inert document and import the node rather than
        // assigning `innerHTML` on a live element. Mermaid already sanitizes under
        // `securityLevel: 'strict'`; this keeps the insertion path free of HTML-string
        // evaluation as well.
        const parsed = new DOMParser().parseFromString(svg, 'text/html');
        const rendered = parsed.body.firstElementChild;
        if (rendered === null || rendered.namespaceURI !== 'http://www.w3.org/2000/svg') {
          throw new Error('Mermaid did not return an SVG element');
        }
        diagram.replaceChildren(document.importNode(rendered, true));
        bindFunctions?.(diagram);
        wrapper.querySelector(`:scope > .${ERROR_CLASS}`)?.remove();
        wrapper.setAttribute('data-aid-mermaid-state', 'rendered');
      } catch {
        // Mermaid can leave its scratch container behind when rendering fails.
        document.getElementById(id)?.remove();
        document.getElementById(`d${id}`)?.remove();
        if (!isCurrent()) return;
        renderError(wrapper, diagram);
      }
    }
  }

  async function run(): Promise<void> {
    scheduled = false;
    if (disposed) return;
    if (document.querySelector(SELECTOR) === null) return;

    const appearance = currentAppearance();
    revision += 1;
    const current = revision;
    const isCurrent = (): boolean => !disposed && current === revision;
    try {
      mermaid ??= await loadMermaid();
      if (!isCurrent()) return;
      await renderAll(appearance, isCurrent);
    } catch {
      // A failed chunk load leaves the highlighted source visible; there is nothing
      // useful to render, and the rest of the page must not be affected.
      for (const wrapper of document.querySelectorAll<HTMLElement>(SELECTOR)) {
        wrapper.setAttribute('data-aid-mermaid-state', 'error');
      }
    }
  }

  function refresh(): void {
    if (disposed || scheduled) return;
    scheduled = true;
    void nextTick().then(run);
  }

  const themeObserver = new MutationObserver(() => {
    refresh();
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class'],
  });

  refresh();

  return {
    refresh,
    uninstall() {
      disposed = true;
      themeObserver.disconnect();
    },
  };
}
