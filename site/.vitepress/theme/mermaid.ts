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
 * Mermaid's default `useMaxWidth` scales a wide flowchart down to the prose column, which
 * turns node labels into unreadable specks. Diagrams are rendered at their natural size
 * inside a scrollable figure with per-diagram zoom controls instead. A fullscreen dialog
 * moves the same SVG into a larger pan/zoom viewport, so ids are never duplicated and the
 * browser supplies the modal focus trap.
 *
 * The theme is part of the render rather than a CSS filter: Mermaid bakes colours into
 * the SVG, so the VitePress appearance switch re-renders every diagram on the page.
 */

import { nextTick } from 'vue';

const SELECTOR = '.vp-doc div.language-mermaid';
const DIAGRAM_CLASS = 'aid-mermaid__diagram';
const STAGE_CLASS = 'aid-mermaid__stage';
const TOOLBAR_CLASS = 'aid-mermaid__toolbar';
const BUTTON_CLASS = 'aid-mermaid__button';
const ZOOM_CLASS = 'aid-mermaid__zoom';
const ERROR_CLASS = 'aid-mermaid__error';
const VIEWER_CLASS = 'aid-mermaid-viewer';
const VIEWER_TITLE_ID = 'aid-mermaid-viewer-title';
const VIEWER_HINT_ID = 'aid-mermaid-viewer-hint';
const VIEWER_CANVAS_CLASS = 'aid-mermaid-viewer__canvas';
const ZOOM_STEP = 1.25;
const PAN_STEP = 60;
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 4;
const INITIAL_FIT_THRESHOLD = 0.75;
const EPSILON = 1e-6;

type MermaidApi = typeof import('mermaid').default;
type Appearance = 'light' | 'dark';
type MermaidTheme = 'default' | 'dark';

interface DiagramSize {
  width: number;
  height: number;
}

interface DiagramState {
  viewport: HTMLElement;
  stage: HTMLElement;
  output: HTMLOutputElement;
  zoomOut: HTMLButtonElement;
  zoomIn: HTMLButtonElement;
  expand: HTMLButtonElement;
  zoom: number;
  width: number;
  height: number;
  svg: SVGSVGElement | null;
}

interface Viewer {
  dialog: HTMLDialogElement;
  canvas: HTMLElement;
  stage: HTMLElement;
  output: HTMLOutputElement;
  zoomOut: HTMLButtonElement;
  zoomIn: HTMLButtonElement;
  releaseDrag: () => void;
}

interface ScrollRatios {
  x: number;
  y: number;
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  startLeft: number;
  startTop: number;
}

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

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  return node;
}

function actionButton(label: string, accessibleName: string): HTMLButtonElement {
  const button = element('button', BUTTON_CLASS);
  button.type = 'button';
  button.textContent = label;
  button.title = accessibleName;
  button.setAttribute('aria-label', accessibleName);
  return button;
}

function zoomOutput(): HTMLOutputElement {
  const output = element('output', ZOOM_CLASS);
  output.textContent = '100%';
  output.setAttribute('aria-label', 'Zoom level');
  return output;
}

function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

function percentOf(zoom: number): string {
  return `${Math.round(zoom * 100)}%`;
}

/**
 * The SVG's layout size in CSS pixels, taken from its viewBox.
 *
 * Mermaid writes the diagram's own dimensions into `viewBox`, whatever the scaled
 * `width="100%"` attribute says, so this is the size that keeps labels readable.
 */
function svgSize(svg: SVGSVGElement): DiagramSize {
  const parts = (svg.getAttribute('viewBox') ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (
    parts.length === 4 &&
    parts.every((value) => Number.isFinite(value)) &&
    parts[2] > 0 &&
    parts[3] > 0
  ) {
    return { width: parts[2], height: parts[3] };
  }

  const width = Number.parseFloat(svg.getAttribute('width') ?? '');
  const height = Number.parseFloat(svg.getAttribute('height') ?? '');
  if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
    return { width, height };
  }
  return { width: 600, height: 400 };
}

function sizeSvg(svg: SVGSVGElement, size: DiagramSize, zoom: number): void {
  const width = size.width * zoom;
  const height = size.height * zoom;
  svg.style.maxWidth = 'none';
  svg.style.width = `${width}px`;
  svg.style.height = `${height}px`;
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
}

function scrollRatios(container: HTMLElement): ScrollRatios {
  return {
    x: (container.scrollLeft + container.clientWidth / 2) / Math.max(container.scrollWidth, 1),
    y: (container.scrollTop + container.clientHeight / 2) / Math.max(container.scrollHeight, 1),
  };
}

function restoreScroll(container: HTMLElement, ratios: ScrollRatios): void {
  const left = ratios.x * container.scrollWidth - container.clientWidth / 2;
  const top = ratios.y * container.scrollHeight - container.clientHeight / 2;
  container.scrollLeft = Math.max(0, Math.min(left, container.scrollWidth - container.clientWidth));
  container.scrollTop = Math.max(0, Math.min(top, container.scrollHeight - container.clientHeight));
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

/**
 * The nearest heading that precedes a diagram block, if the page has one.
 *
 * Mermaid 13 writes `role="img"` on every SVG root, so each diagram is an image to
 * assistive technology and needs an accessible name. Mermaid itself supplies one only when
 * the diagram source declares `accTitle`; otherwise the heading above the fence is the
 * text the reader uses to place the diagram in context.
 */
function nearestHeading(wrapper: Element): string | undefined {
  const headingText = (node: Element): string =>
    (node.textContent ?? '').replace(/\s+/g, ' ').trim();

  for (let node: Element | null = wrapper; node !== null; node = node.parentElement) {
    for (
      let sibling = node.previousElementSibling;
      sibling !== null;
      sibling = sibling.previousElementSibling
    ) {
      const headings = sibling.matches('h1, h2, h3, h4, h5, h6')
        ? [sibling]
        : [...sibling.querySelectorAll('h1, h2, h3, h4, h5, h6')];
      for (let index = headings.length - 1; index >= 0; index -= 1) {
        const text = headingText(headings[index]);
        if (text !== '') return text;
      }
    }
  }

  const title = document.querySelector('h1');
  const text = title === null ? '' : headingText(title);
  return text === '' ? undefined : text;
}

/**
 * Whether an SVG already has a non-empty accessible name.
 *
 * A name can come from `aria-label`, a direct `<title>` child, or `aria-labelledby`
 * pointing at text inside the SVG (Mermaid 13 writes the last of these for `accTitle`).
 */
function hasAccessibleName(svg: SVGSVGElement): boolean {
  if ((svg.getAttribute('aria-label') ?? '').trim() !== '') return true;
  if ((svg.querySelector(':scope > title')?.textContent ?? '').trim() !== '') return true;

  const references = (svg.getAttribute('aria-labelledby') ?? '')
    .split(/\s+/)
    .filter((id) => id !== '');
  if (references.length === 0) return false;

  const byId = new Map<string, Element>();
  for (const node of svg.querySelectorAll('[id]')) {
    const id = node.getAttribute('id');
    if (id !== null) byId.set(id, node);
  }
  return references.some((id) => (byId.get(id)?.textContent ?? '').trim() !== '');
}

/**
 * Names a diagram whose source did not, so the `role="img"` root is not an unlabelled
 * image. An author's `accTitle` is kept as Mermaid wrote it.
 */
function ensureAccessibleName(svg: SVGSVGElement, wrapper: Element): void {
  if (hasAccessibleName(svg)) return;
  const heading = nearestHeading(wrapper);
  svg.setAttribute('aria-label', heading === undefined ? 'Mermaid diagram' : `${heading} diagram`);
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
  const states = new WeakMap<HTMLElement, DiagramState>();
  let viewer: Viewer | undefined;
  let viewed: DiagramState | undefined;
  let viewerZoom = 1;
  let lockedOverflow: { html: string; body: string } | undefined;
  let inlineScroll: { left: number; top: number } | undefined;

  function applyInlineZoom(state: DiagramState, preserveCenter: boolean): void {
    state.zoom = clampZoom(state.zoom);
    state.output.textContent = percentOf(state.zoom);
    state.zoomOut.setAttribute(
      'aria-disabled',
      state.zoom <= MIN_ZOOM + EPSILON ? 'true' : 'false',
    );
    state.zoomIn.setAttribute('aria-disabled', state.zoom >= MAX_ZOOM - EPSILON ? 'true' : 'false');
    if (state.svg === null || viewed === state) return;

    const ratios = preserveCenter ? scrollRatios(state.viewport) : undefined;
    sizeSvg(state.svg, { width: state.width, height: state.height }, state.zoom);
    if (ratios !== undefined) restoreScroll(state.viewport, ratios);
  }

  function setInlineZoom(state: DiagramState, zoom: number, preserveCenter: boolean): void {
    state.zoom = zoom;
    applyInlineZoom(state, preserveCenter);
  }

  function ensureState(wrapper: HTMLElement): DiagramState {
    const existing = states.get(wrapper);
    if (existing?.viewport.isConnected && existing.viewport.parentElement === wrapper) {
      return existing;
    }

    for (const stale of wrapper.querySelectorAll(
      `:scope > .${TOOLBAR_CLASS}, :scope > .${DIAGRAM_CLASS}`,
    )) {
      stale.remove();
    }

    const toolbar = element('div', TOOLBAR_CLASS);
    toolbar.setAttribute('role', 'group');
    toolbar.setAttribute('aria-label', 'Diagram controls');
    const zoomOut = actionButton('−', 'Zoom out diagram');
    const output = zoomOutput();
    const zoomIn = actionButton('+', 'Zoom in diagram');
    const reset = actionButton('Reset', 'Reset zoom to 100%');
    const expand = actionButton('Expand', 'Expand diagram');
    expand.setAttribute('aria-haspopup', 'dialog');
    expand.setAttribute('aria-expanded', 'false');
    toolbar.append(zoomOut, output, zoomIn, reset, expand);

    const viewport = element('div', DIAGRAM_CLASS);
    viewport.tabIndex = 0;
    viewport.setAttribute('role', 'group');
    viewport.setAttribute('aria-label', 'Scrollable diagram');
    const stage = element('div', STAGE_CLASS);
    viewport.append(stage);
    wrapper.append(toolbar, viewport);

    const state: DiagramState = {
      viewport,
      stage,
      output,
      zoomOut,
      zoomIn,
      expand,
      zoom: 1,
      width: 1,
      height: 1,
      svg: null,
    };
    zoomOut.addEventListener('click', () => setInlineZoom(state, state.zoom / ZOOM_STEP, true));
    zoomIn.addEventListener('click', () => setInlineZoom(state, state.zoom * ZOOM_STEP, true));
    reset.addEventListener('click', () => setInlineZoom(state, 1, true));
    expand.addEventListener('click', () => openViewer(state));
    states.set(wrapper, state);
    return state;
  }

  function lockScroll(): void {
    if (lockedOverflow !== undefined) return;
    lockedOverflow = {
      html: document.documentElement.style.overflow,
      body: document.body.style.overflow,
    };
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
  }

  function unlockScroll(): void {
    if (lockedOverflow === undefined) return;
    document.documentElement.style.overflow = lockedOverflow.html;
    document.body.style.overflow = lockedOverflow.body;
    lockedOverflow = undefined;
  }

  function createViewer(): Viewer {
    const dialog = element('dialog', VIEWER_CLASS);
    dialog.setAttribute('aria-labelledby', VIEWER_TITLE_ID);
    dialog.setAttribute('aria-describedby', VIEWER_HINT_ID);

    const frame = element('div', 'aid-mermaid-viewer__frame');
    const header = element('div', 'aid-mermaid-viewer__header');
    const title = element('h2', 'aid-mermaid-viewer__title');
    title.id = VIEWER_TITLE_ID;
    title.textContent = 'Diagram viewer';

    const toolbar = element('div', 'aid-mermaid-viewer__toolbar');
    toolbar.setAttribute('role', 'group');
    toolbar.setAttribute('aria-label', 'Diagram viewer controls');
    const zoomOut = actionButton('−', 'Zoom out diagram');
    const output = zoomOutput();
    const zoomIn = actionButton('+', 'Zoom in diagram');
    const fit = actionButton('Fit', 'Fit diagram to view');
    const reset = actionButton('Reset', 'Reset zoom to 100%');
    const close = actionButton('Close', 'Close diagram viewer');
    toolbar.append(zoomOut, output, zoomIn, fit, reset, close);
    header.append(title, toolbar);

    const canvas = element('div', VIEWER_CANVAS_CLASS);
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'group');
    canvas.setAttribute('aria-label', 'Diagram canvas');
    const stage = element('div', STAGE_CLASS);
    canvas.append(stage);

    const hint = element('p', 'aid-mermaid-viewer__hint');
    hint.id = VIEWER_HINT_ID;
    hint.textContent =
      'Zoom with the controls or + and − keys (0 resets to 100%). Drag or use arrow keys to pan. Press Escape to close.';
    frame.append(header, canvas, hint);
    dialog.append(frame);
    document.body.append(dialog);

    let drag: DragState | undefined;
    function endDrag(event?: PointerEvent): void {
      if (drag === undefined) return;
      if (event !== undefined && event.pointerId !== drag.pointerId) return;
      if (canvas.hasPointerCapture(drag.pointerId)) {
        canvas.releasePointerCapture(drag.pointerId);
      }
      canvas.classList.remove('is-dragging');
      drag = undefined;
    }

    canvas.addEventListener('pointerdown', (event) => {
      if (event.pointerType !== 'mouse' || event.button !== 0) return;
      drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startLeft: canvas.scrollLeft,
        startTop: canvas.scrollTop,
      };
      canvas.setPointerCapture(event.pointerId);
      canvas.classList.add('is-dragging');
      canvas.focus({ preventScroll: true });
      event.preventDefault();
    });
    canvas.addEventListener('pointermove', (event) => {
      if (drag === undefined || event.pointerId !== drag.pointerId) return;
      canvas.scrollLeft = drag.startLeft - (event.clientX - drag.startX);
      canvas.scrollTop = drag.startTop - (event.clientY - drag.startY);
    });
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('lostpointercapture', () => {
      if (drag === undefined) return;
      canvas.classList.remove('is-dragging');
      drag = undefined;
    });

    zoomOut.addEventListener('click', () => setViewerZoom(viewerZoom / ZOOM_STEP, true));
    zoomIn.addEventListener('click', () => setViewerZoom(viewerZoom * ZOOM_STEP, true));
    fit.addEventListener('click', () => {
      if (viewed === undefined) return;
      applyViewerZoom(fitViewerScale(viewed), false);
      canvas.scrollLeft = 0;
      canvas.scrollTop = 0;
    });
    reset.addEventListener('click', () => setViewerZoom(1, true));
    close.addEventListener('click', () => closeViewer(true));
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      closeViewer(true);
    });
    dialog.addEventListener('close', () => {
      if (viewed !== undefined) closeViewer(false);
    });
    dialog.addEventListener('keydown', (event) => {
      // VitePress binds `/`, Ctrl/Cmd+K and the search box's arrow keys at window level.
      // Letting these key events bubble would mount the hidden search dialog behind the
      // top layer and steal the arrow keys promised for panning.
      event.stopPropagation();
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      switch (event.key) {
        case 'ArrowLeft':
          event.preventDefault();
          canvas.scrollLeft -= PAN_STEP;
          break;
        case 'ArrowRight':
          event.preventDefault();
          canvas.scrollLeft += PAN_STEP;
          break;
        case 'ArrowUp':
          event.preventDefault();
          canvas.scrollTop -= PAN_STEP;
          break;
        case 'ArrowDown':
          event.preventDefault();
          canvas.scrollTop += PAN_STEP;
          break;
        case '+':
        case '=':
          event.preventDefault();
          setViewerZoom(viewerZoom * ZOOM_STEP, true);
          break;
        case '-':
          event.preventDefault();
          setViewerZoom(viewerZoom / ZOOM_STEP, true);
          break;
        case '0':
          event.preventDefault();
          setViewerZoom(1, true);
          break;
        default:
          break;
      }
    });

    return { dialog, canvas, stage, output, zoomOut, zoomIn, releaseDrag: () => endDrag() };
  }

  function ensureViewer(): Viewer {
    viewer ??= createViewer();
    return viewer;
  }

  function fitViewerScale(state: DiagramState): number {
    const current = ensureViewer();
    const canvasStyle = getComputedStyle(current.canvas);
    const stageStyle = getComputedStyle(current.stage);
    const horizontalPadding = (style: CSSStyleDeclaration): number =>
      (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
    const verticalPadding = (style: CSSStyleDeclaration): number =>
      (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
    const availableWidth = Math.max(
      1,
      current.canvas.clientWidth - horizontalPadding(canvasStyle) - horizontalPadding(stageStyle),
    );
    const availableHeight = Math.max(
      1,
      current.canvas.clientHeight - verticalPadding(canvasStyle) - verticalPadding(stageStyle),
    );
    return Math.min(
      1,
      availableWidth / Math.max(state.width, 1),
      availableHeight / Math.max(state.height, 1),
    );
  }

  function applyViewerZoom(zoom: number, preserveCenter: boolean): void {
    if (viewer === undefined || viewed === undefined) return;
    const ratios = preserveCenter ? scrollRatios(viewer.canvas) : undefined;
    viewerZoom = clampZoom(zoom);
    if (viewed.svg !== null) {
      sizeSvg(viewed.svg, { width: viewed.width, height: viewed.height }, viewerZoom);
    }
    viewer.output.textContent = percentOf(viewerZoom);
    viewer.zoomOut.setAttribute(
      'aria-disabled',
      viewerZoom <= MIN_ZOOM + EPSILON ? 'true' : 'false',
    );
    viewer.zoomIn.setAttribute(
      'aria-disabled',
      viewerZoom >= MAX_ZOOM - EPSILON ? 'true' : 'false',
    );
    if (ratios !== undefined) restoreScroll(viewer.canvas, ratios);
  }

  function setViewerZoom(zoom: number, preserveCenter: boolean): void {
    if (viewed === undefined) return;
    applyViewerZoom(zoom, preserveCenter);
  }

  function openViewer(state: DiagramState): void {
    if (viewed !== undefined || state.svg === null) return;
    const current = ensureViewer();
    viewed = state;
    state.expand.setAttribute('aria-expanded', 'true');
    inlineScroll = { left: state.viewport.scrollLeft, top: state.viewport.scrollTop };
    state.svg.remove();
    current.stage.replaceChildren(state.svg);
    current.dialog.showModal();
    lockScroll();

    const fit = fitViewerScale(state);
    const initial = fit >= INITIAL_FIT_THRESHOLD ? fit : 1;
    applyViewerZoom(initial, false);
    current.canvas.scrollLeft = 0;
    current.canvas.scrollTop = 0;
    current.canvas.focus({ preventScroll: true });
  }

  function closeViewer(restoreFocus: boolean): void {
    const state = viewed;
    if (state === undefined) return;
    viewed = undefined;
    state.expand.setAttribute('aria-expanded', 'false');
    const savedScroll = inlineScroll;
    inlineScroll = undefined;

    const current = viewer;
    if (current !== undefined) {
      current.releaseDrag();
      if (state.svg !== null) {
        state.svg.remove();
        if (state.stage.isConnected) {
          const currentSvg = state.stage.querySelector<SVGSVGElement>(':scope > svg');
          if (currentSvg === null) {
            state.stage.append(state.svg);
            sizeSvg(state.svg, { width: state.width, height: state.height }, state.zoom);
          } else {
            state.svg = currentSvg;
          }
        }
      }
      current.stage.replaceChildren();
      if (current.dialog.open) current.dialog.close();
    }
    if (savedScroll !== undefined && state.viewport.isConnected) {
      state.viewport.scrollLeft = savedScroll.left;
      state.viewport.scrollTop = savedScroll.top;
    }
    viewerZoom = 1;
    unlockScroll();
    if (restoreFocus && state.expand.isConnected) state.expand.focus();
  }

  function renderError(
    wrapper: HTMLElement,
    message = 'This diagram could not be rendered. Its source is shown below.',
  ): void {
    const state = states.get(wrapper);
    if (state !== undefined) {
      if (viewed === state) closeViewer(false);
      state.svg = null;
      state.stage.replaceChildren();
    }
    wrapper.classList.remove('aid-mermaid--waiting');
    wrapper.removeAttribute('aria-busy');
    let notice = wrapper.querySelector<HTMLElement>(`:scope > .${ERROR_CLASS}`);
    if (notice === null) {
      notice = element('p', ERROR_CLASS);
      notice.setAttribute('role', 'status');
      wrapper.append(notice);
    }
    notice.textContent = message;
    wrapper.setAttribute('data-aid-mermaid-state', 'error');
  }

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
      if (source === undefined || source.trim() === '') {
        if (wrapper.getAttribute('data-aid-mermaid-state') !== 'error') {
          wrapper.classList.add('aid-mermaid');
          renderError(wrapper, 'This diagram has no Mermaid source.');
        }
        continue;
      }
      if (
        wrapper.getAttribute('data-aid-mermaid-state') === 'rendered' &&
        wrapper.getAttribute('data-aid-mermaid-theme') === appearance
      ) {
        continue;
      }

      wrapper.classList.add('aid-mermaid');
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
        const renderedSvg = document.importNode(rendered, true) as SVGSVGElement;
        ensureAccessibleName(renderedSvg, wrapper);
        const state = ensureState(wrapper);
        const size = svgSize(renderedSvg);
        state.width = size.width;
        state.height = size.height;
        state.svg = renderedSvg;
        state.stage.replaceChildren(renderedSvg);
        bindFunctions?.(state.stage);
        wrapper.querySelector(`:scope > .${ERROR_CLASS}`)?.remove();
        applyInlineZoom(state, false);
        wrapper.setAttribute('data-aid-mermaid-theme', appearance);
        wrapper.setAttribute('data-aid-mermaid-state', 'rendered');
        wrapper.classList.remove('aid-mermaid--waiting');
        wrapper.removeAttribute('aria-busy');
      } catch {
        // Mermaid can leave its scratch container behind when rendering fails.
        document.getElementById(id)?.remove();
        document.getElementById(`d${id}`)?.remove();
        if (!isCurrent()) return;
        renderError(wrapper);
      }
    }
  }

  async function run(): Promise<void> {
    scheduled = false;
    if (disposed) return;
    const wrappers = document.querySelectorAll<HTMLElement>(SELECTOR);
    if (wrappers.length === 0) return;

    const appearance = currentAppearance();
    for (const wrapper of wrappers) {
      wrapper.classList.add('aid-mermaid');
      if (wrapper.getAttribute('data-aid-mermaid-state') === null) {
        const source = sourceOf(wrapper);
        if (source === undefined || source.trim() === '') {
          renderError(wrapper, 'This diagram has no Mermaid source.');
          continue;
        }
        wrapper.classList.add('aid-mermaid--waiting');
        wrapper.setAttribute('aria-busy', 'true');
      }
    }
    revision += 1;
    const current = revision;
    const isCurrent = (): boolean => !disposed && current === revision;
    try {
      mermaid ??= await loadMermaid();
      if (!isCurrent()) return;
      await renderAll(appearance, isCurrent);
    } catch {
      // A failed chunk load reveals each source fallback with a notice instead of leaving
      // the block empty.
      for (const wrapper of document.querySelectorAll<HTMLElement>(SELECTOR)) {
        renderError(wrapper);
      }
    }
  }

  function refresh(): void {
    if (disposed || scheduled) return;
    // A theme change or route update while the dialog is open must close it before the
    // SVG is re-rendered or the page content is replaced.
    if (viewed !== undefined) closeViewer(false);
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
      if (viewed !== undefined) closeViewer(false);
      disposed = true;
      themeObserver.disconnect();
      viewer?.releaseDrag();
      viewer?.dialog.remove();
      viewer = undefined;
      unlockScroll();
    },
  };
}
