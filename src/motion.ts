/** Movement that CSS cannot do alone, because elements are replaced or change place. */
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const TIMING = { duration: 200, easing: 'cubic-bezier(.2, .8, .2, 1)' };

export const scrolling = (): ScrollBehavior => (reduced.matches ? 'auto' : 'smooth');

function move(element: Element, frames: Keyframe[]) {
  if (!reduced.matches) element.animate(frames, TIMING);
}

/** Applies a change that shifts an element, which then slides to its new place. */
export function glide(element: Element, change: () => void) {
  const before = element.getBoundingClientRect().top;
  change();
  const offset = before - element.getBoundingClientRect().top;
  if (offset) move(element, [{ transform: `translateY(${offset}px)` }, { transform: 'none' }]);
}

/** Shows another icon in a button. */
export function setIcon(button: Element, icon: string) {
  const use = button.querySelector('use')!;
  if (use.getAttribute('href') === `#i-${icon}`) return;
  use.setAttribute('href', `#i-${icon}`);
  move(button.querySelector('svg')!, [{ transform: 'scale(.6)', opacity: 0.3 }, { transform: 'none', opacity: 1 }]);
}

const shown = new WeakMap<Element, { owner: unknown; keys: unknown[] }>();

/**
 * Replaces the rows of a list. When rows were added or removed, new ones fade in and the others slide.
 * Nothing moves for another `owner`, as with another track, or when rows were merely edited.
 */
export function setRows(list: Element, owner: unknown, rows: HTMLElement[], keys: unknown[]) {
  const last = shown.get(list);
  shown.set(list, { owner, keys });
  const animate = !!last && last.owner === owner && last.keys.length !== keys.length && list.getClientRects().length > 0;
  const before = new Map(animate ? last.keys.map((key, i) => [key, list.children[i]?.getBoundingClientRect().top]) : []);
  const scroll = list.scrollTop;
  list.replaceChildren(...rows);
  list.scrollTop = scroll;
  if (!animate) return;
  rows.forEach((row, i) => {
    const from = before.get(keys[i]);
    if (from === undefined) move(row, [{ transform: 'translateY(-8px)', opacity: 0 }, { transform: 'none', opacity: 1 }]);
    else {
      const offset = from - row.getBoundingClientRect().top;
      if (offset) move(row, [{ transform: `translateY(${offset}px)` }, { transform: 'none' }]);
    }
  });
}
