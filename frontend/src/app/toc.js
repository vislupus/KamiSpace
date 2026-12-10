// The small map of a page at its right edge: one dash per heading. Pointing
// at it shows the headings by name; choosing one goes there.
import { h, replace } from '../lib/dom.js';
import { t } from '../lib/i18n.js';

const HEADINGS = 'h1, h2, h3';

export function mountToc({ scroller, content, host }) {
  const dashes = h('div', { class: 'toc-dashes', 'aria-hidden': 'true' });
  const list = h('div', { class: 'toc-list', role: 'list' });
  const el = h('nav', { class: 'toc', 'aria-label': t('Table of contents'), hidden: true }, dashes, list);
  host.append(el);

  let headings = [];
  let active = -1;
  let frame = 0;
  let timer = 0;
  let shown = true;
  let placed = 0;

  // Like in Notion: the map starts below the cover (never on the picture)
  // and, once the cover has scrolled away, stays near the top of the window.
  function place() {
    placed = 0;
    if (el.hidden) return;
    const top = scroller.getBoundingClientRect().top;
    const cover = scroller.querySelector('.page-cover');
    const coverBottom = cover?.isConnected && cover.offsetHeight ? cover.getBoundingClientRect().bottom : top;
    const at = Math.round(Math.max(top + 48, coverBottom + 56));
    el.style.top = `${at}px`;
    const room = Math.max(120, window.innerHeight - at - 24);
    el.style.maxHeight = `${room}px`;
    list.style.maxHeight = `${room}px`;
  }
  const schedule = () => {
    if (!placed) placed = requestAnimationFrame(place);
  };

  function collect() {
    headings = [...content.querySelectorAll(HEADINGS)].filter(
      // Headings of the page itself, not of something shown inside it.
      (heading) => heading.textContent.trim() && !heading.closest('.database-block, .bookmark, table'),
    );
  }

  function go(index) {
    const heading = headings[index];
    if (!heading?.isConnected) return;
    const top = heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    scroller.scrollTo({ top: Math.max(0, top - 18) });
    // A toggle heading that is closed still gets the eye.
    heading.classList.add('toc-target');
    setTimeout(() => heading.classList.remove('toc-target'), 1400);
  }

  function mark() {
    frame = 0;
    if (!headings.length) return;
    const line = scroller.getBoundingClientRect().top + 90;
    let current = 0;
    headings.forEach((heading, index) => {
      if (heading.getBoundingClientRect().top <= line) current = index;
    });
    if (current === active) return;
    active = current;
    for (const parent of [dashes, list]) {
      [...parent.children].forEach((child, index) => child.classList.toggle('is-active', index === active));
    }
  }

  function render() {
    collect();
    el.hidden = !shown || headings.length < 1;
    if (el.hidden) return;
    const level = (heading) => Number(heading.tagName.slice(1));
    replace(
      dashes,
      headings.map((heading) => h('span', { class: `toc-dash is-level-${level(heading)}` })),
    );
    replace(
      list,
      headings.map((heading, index) =>
        h(
          'button',
          {
            class: `toc-item is-level-${level(heading)}`,
            type: 'button',
            role: 'listitem',
            title: heading.textContent.trim(),
            onclick: () => go(index),
          },
          heading.textContent.trim(),
        ),
      ),
    );
    active = -1;
    mark();
    place();
  }

  const onScroll = () => {
    if (!frame) frame = requestAnimationFrame(mark);
    schedule();
  };
  scroller.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', schedule);
  // A cover added, removed or loaded moves the map.
  const resized = new ResizeObserver(schedule);
  for (const part of [scroller.querySelector('.page-cover'), content]) if (part) resized.observe(part);

  return {
    /** The text changed: look at the headings again (not on every key). */
    refresh() {
      clearTimeout(timer);
      timer = setTimeout(render, 250);
    },
    setShown(value) {
      shown = Boolean(value);
      render();
    },
    render,
    destroy() {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      cancelAnimationFrame(placed);
      resized.disconnect();
      window.removeEventListener('resize', schedule);
      scroller.removeEventListener('scroll', onScroll);
      el.remove();
    },
  };
}
