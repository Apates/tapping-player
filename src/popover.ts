/** Small windows that open from the button they belong to and close on a click elsewhere. */

type Anchor = HTMLElement | DOMRect;

const GAP = 10, MARGIN = 8;
let current: { pop: HTMLElement; anchor: Anchor; at: DOMRect } | null = null;

const triggers = (pop: HTMLElement) => document.querySelectorAll<HTMLElement>(`[aria-controls="${pop.id}"]`);

function place() {
  if (!current) return;
  const { pop, anchor } = current;
  // Lists are redrawn while editing, which replaces the button; stay where it was.
  if (!(anchor instanceof HTMLElement) || anchor.isConnected) current.at = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : anchor;
  const { at } = current;
  const above = at.top > innerHeight - at.bottom;
  const room = (above ? at.top : innerHeight - at.bottom) - GAP - MARGIN;
  (pop.firstElementChild as HTMLElement).style.maxHeight = `${Math.max(120, room)}px`;
  const middle = at.left + at.width / 2, width = pop.offsetWidth;
  const left = Math.max(MARGIN, Math.min(innerWidth - width - MARGIN, middle - width / 2));
  pop.style.left = `${left}px`;
  pop.style.top = above ? 'auto' : `${at.bottom + GAP}px`;
  pop.style.bottom = above ? `${innerHeight - at.top + GAP}px` : 'auto';
  pop.style.setProperty('--pointer', `${Math.max(18, Math.min(width - 18, middle - left))}px`);
  pop.classList.toggle('above', above);
}

export function openPopover(id: string, anchor: Anchor) {
  closePopover();
  const pop = document.getElementById(id)!;
  pop.hidden = false;
  current = { pop, anchor, at: new DOMRect() };
  if (anchor instanceof HTMLElement && anchor.hasAttribute('aria-controls')) anchor.setAttribute('aria-expanded', 'true');
  place();
  pop.focus({ preventScroll: true });
}

export function closePopover() {
  if (!current) return;
  const { pop, anchor } = current;
  current = null;
  // Leaving a field commits its value, which must happen while it is still visible.
  const inside = pop.contains(document.activeElement);
  if (inside) (document.activeElement as HTMLElement).blur();
  pop.hidden = true;
  for (const t of triggers(pop)) t.setAttribute('aria-expanded', 'false');
  if (inside && anchor instanceof HTMLElement && anchor.isConnected) anchor.focus({ preventScroll: true });
}

/** Makes a button open and close its popover. `prepare` runs before it opens. */
export function trigger(button: HTMLElement, id: string, prepare?: () => void) {
  button.setAttribute('aria-controls', id);
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-haspopup', 'dialog');
  button.addEventListener('click', () => {
    if (current?.pop.id === id && current.anchor === button) { closePopover(); return; }
    prepare?.();
    openPopover(id, button);
  });
}

document.addEventListener('pointerdown', (e) => {
  const target = e.target as HTMLElement;
  // Playback controls stay usable, to listen while adjusting; a popover's own button toggles it.
  if (!current || current.pop.contains(target) || target.closest('[data-keep-open]')) return;
  if (current.anchor instanceof HTMLElement && current.anchor.contains(target)) return;
  closePopover();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && current && !document.querySelector('dialog[open]')) { e.preventDefault(); closePopover(); }
});
addEventListener('resize', place);
