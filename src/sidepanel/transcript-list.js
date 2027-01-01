// Variable-height window. Keep measured heights and reuse unchanged visible cards.
const WINDOW_THRESHOLD = 48;
export function createList(list, makeCard, onFollow) {
  const heights = new Map();
  let rows = [], follow = true, mode, frame;
  let lower = 0, upper = Infinity;
  function setFollow(value) {
    if (follow === value) return;
    follow = value;
    onFollow(value);
  }
  const spacer = () => {
    const node = document.createElement('div');
    node.style.flex = 'none';
    return node;
  };
  const top = spacer(), bottom = spacer();
  list.append(top, bottom);
  const nodes = new Map();
  // Size changes arrive after layout, including asynchronously expanded analyses.
  const sizes = new ResizeObserver(entries => {
    let changed = false;
    for (const {target, borderBoxSize} of entries) {
      const id = target.dataset.id;
      if (nodes.get(id)?.node !== target) continue;
      const size = borderBoxSize[0]?.blockSize;
      if (!size || heights.get(id) === size + 8) continue;
      heights.set(id, size + 8);
      changed = true;
    }
    if (changed && rows.length > WINDOW_THRESHOLD) schedule();
  });

  function draw() {
    frame = null;
    let start = 0, end = rows.length, above = 0, below = 0;
    lower = 0;
    upper = Infinity;
    if (rows.length > WINDOW_THRESHOLD) {
      const positions = [0];
      for (const row of rows) positions.push(positions.at(-1) + (heights.get(row.id) || 98));
      const total = positions.at(-1);
      const viewport = list.clientHeight;
      const y = follow ? total - viewport : list.scrollTop;
      while (start < rows.length - 1 && positions[start + 1] < y - 900) start++;
      end = start;
      while (end < rows.length && positions[end] < y + viewport + 1000) end++;
      above = positions[start];
      below = total - positions[end];
      // Only move the rendered window when the viewport approaches its edge.
      if (start > 0) lower = above + 300;
      if (end < rows.length) upper = positions[end] - viewport - 300;
    }
    const visible = rows.slice(start, end);
    const ids = new Set(visible.map(r => r.id));
    for (const [id, {node}] of nodes) {
      if (!ids.has(id)) { sizes.unobserve(node); node.remove(); nodes.delete(id); }
    }
    top.style.height = above + 'px';
    bottom.style.height = below + 'px';
    let prev = top;
    for (const row of visible) {
      let item = nodes.get(row.id);
      if (!item || item.dirty || item.row !== row || item.mode !== mode) {
        const node = makeCard(row, !row.isFinal);
        if (item) {
          sizes.unobserve(item.node);
          item.node.replaceWith(node);
        }
        sizes.observe(node);
        item = {node,row,mode};
        nodes.set(row.id,item);
      }
      if (prev.nextSibling !== item.node) prev.after(item.node);
      prev = item.node;
    }
    if (follow) list.scrollTop = list.scrollHeight;
  }
  function schedule() {
    if (frame == null) frame = requestAnimationFrame(draw);
  }
  list.addEventListener('scroll', () => {
    const y = list.scrollTop;
    // Never write scrollTop in response to an ordinary scroll near the bottom.
    setFollow(list.scrollHeight - list.clientHeight - y <= 1);
    if (y < lower || y > upper) schedule();
  }, {passive:true});
  new ResizeObserver(schedule).observe(list);
  return {
    update(entries, interim, query, auto, displayMode) {
      const q = query.trim().toLowerCase();
      rows = interim ? [...entries, interim] : entries;
      if (q) rows = rows.filter(e => [e.original,e.translated].some(v => v?.toLowerCase().includes(q)));
      if (!rows.length || heights.size > 5000) heights.clear();
      mode = displayMode;
      follow = auto;
      schedule();
      return rows.length;
    },
    follow(value) {
      setFollow(value);
      if (value) schedule();
    },
    refresh(id) {
      const item = nodes.get(id);
      if (!item) return;
      // Keep the old card until replacement so the scroll range never collapses.
      item.dirty = true;
      schedule();
    },
  };
}
