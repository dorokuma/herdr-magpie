// JSON-level merge of an existing layouts/Magpie.json with a freshly released
// one, so a third-party mod's injections survive an update.
//
// The release layout is the base: cloned_from, options and every built-in node
// move forward with the version. What a person added on top — top-level fields
// such as link_handlers, their own options keys, a wrapper row around a known
// node, or their own block inside a known container — is put back afterwards.
//
// Pure data in, pure data out: no filesystem, no shell, no host, and zero
// external imports so both QuickJS and standalone Node (without node_modules)
// can import this module directly during self-updates.
export const UPDATE_LAYOUT_ANCHORS = [
  "sidebar", "sidebar-top", "sidebar-lists", "sidebar-footer", "spaces", "agents",
  "work", "tabs", "work-body", "work-bottom", "sheet", "main", "panel", "panel-body", "files", "changes", "routing",
];
export const UPDATE_LAYOUT_CONTAINERS = [
  "sheet", "work-body", "panel-body", "sidebar", "sidebar-lists", "work", "work-bottom", "root",
];

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Canonical JSON signature: object keys sorted, array order preserved. */
function stableStringify(val) {
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(",")}]`;
  if (isPlainObject(val)) {
    return `{${Object.keys(val).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(val[k])}`).join(",")}}`;
  }
  return JSON.stringify(val);
}

/** Deep clone through JSON so no object is shared between old and merged trees. */
function clone(v) {
  if (v === undefined) return undefined;
  return JSON.parse(JSON.stringify(v));
}

/** Every node id anywhere in a document, so a merge can never repeat one. */
function collectIds(value, out = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) collectIds(item, out);
    return out;
  }
  if (!isPlainObject(value)) return out;
  const id = value.id;
  if (typeof id === "string" && id !== "") out.add(id);
  for (const v of Object.values(value)) collectIds(v, out);
  return out;
}

/** The first string key of an object that holds one: a node's stable handle. */
function nodeIdOf(node) {
  if (!isPlainObject(node)) return "";
  const id = node.id;
  if (typeof id === "string" && id !== "" && UPDATE_LAYOUT_ANCHORS.includes(id)) return id;
  return "";
}

/**
 * Walk a document and collect every node that carries one of the known anchor
 * ids, together with the container array it sits in and its index there.
 * @param {any} doc
 */
function locateAnchors(doc) {
  /** @type {{ id: string, node: any, parent: any[], index: number, owner: any }[]} */
  const found = [];
  const walk = (value, owner) => {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        const id = nodeIdOf(item);
        if (id && UPDATE_LAYOUT_ANCHORS.includes(id)) found.push({ id, node: item, parent: value, index: i, owner });
        walk(item, owner);
      }
      return;
    }
    if (!isPlainObject(value)) return;
    const selfOwner = value.id !== undefined ? value : owner;
    for (const v of Object.values(value)) walk(v, selfOwner);
  };
  walk(doc, null);
  return found;
}

/** The child list of a container node: `children` when present, else the array itself. */
function childrenOf(container) {
  if (isPlainObject(container) && Array.isArray(container.children)) return container.children;
  return Array.isArray(container) ? container : null;
}

/** Merge two option objects: the new definition wins, unknown old keys are kept. */
function mergeOptions(oldOpts, newOpts) {
  const out = isPlainObject(newOpts) ? clone(newOpts) : {};
  if (!isPlainObject(oldOpts)) return out;
  for (const [k, v] of Object.entries(oldOpts)) {
    if (!(k in out)) out[k] = clone(v);
  }
  return out;
}

/**
 * Merge the top level of two layouts: the new document is the base, and the old
 * document contributes only what the new one has no opinion about.
 * @param {any} oldDoc
 * @param {any} newDoc
 */
function mergeTopLevel(oldDoc, newDoc) {
  const out = isPlainObject(newDoc) ? clone(newDoc) : {};
  if (!isPlainObject(oldDoc)) return out;
  for (const [k, v] of Object.entries(oldDoc)) {
    if (k === "options") { out.options = mergeOptions(oldDoc.options, newDoc.options); continue; }
    if (k === "children") continue; // containers are handled per node
    if (!(k in out)) out[k] = clone(v);
  }
  // A list of handler names is unioned, never replaced: a third party that
  // registered its own link handler keeps it next to the built-in ones.
  const oldHandlers = Array.isArray(oldDoc.link_handlers) ? oldDoc.link_handlers : null;
  const newHandlers = Array.isArray(out.link_handlers) ? out.link_handlers : null;
  if (oldHandlers || newHandlers) {
    const merged = [];
    for (const h of [...(newHandlers || []), ...(oldHandlers || [])]) {
      if (!merged.some((x) => JSON.stringify(x) === JSON.stringify(h))) merged.push(clone(h));
    }
    out.link_handlers = merged;
  }
  return out;
}

/**
 * Put the old wrapper of an anchor back around the new node, keeping the
 * wrapper's own attributes and its sibling children, and giving the wrapped
 * node the old size it needed to sit in that row.
 * @param {any} oldWrapper the container node the old anchor sat in
 * @param {any} oldAnchor the anchor node the old document held inside it
 * @param {any} newAnchor the release's definition of that anchor
 */
function rewrap(oldWrapper, oldAnchor, newAnchor) {
  const wrapper = clone(oldWrapper);
  const list = childrenOf(wrapper);
  if (!list) return newAnchor;
  const anchorId = isPlainObject(oldAnchor) && typeof oldAnchor.id === "string" ? oldAnchor.id : "";
  // Siblings of the anchor inside this wrapper, minus the anchor itself.
  const inner = list.filter((c) => !(isPlainObject(c) && c.id === anchorId));
  // A wrapper holding other known anchors is a real container, not a custom
  // row built around one node: leave the release's definition standing.
  const known = inner.filter((c) => { const id = nodeIdOf(c); return id && UPDATE_LAYOUT_ANCHORS.includes(id); });
  if (known.length) return newAnchor;
  const idx = list.findIndex((c) => isPlainObject(c) && c.id === anchorId);
  if (idx < 0) return newAnchor;
  // The wrapped node keeps the size the person gave it to sit in this row: a
  // flexible weight they set for the wrapper outranks the release's default, or
  // the row collapses the node it holds to nothing.
  if (isPlainObject(newAnchor) && oldAnchor.size !== undefined) {
    newAnchor.size = clone(oldAnchor.size);
  }
  list[idx] = newAnchor;
  wrapper.children = list;
  return wrapper;
}

/**
 * Restore third-party blocks that a container gained, anchoring each one to the
 * known node it follows in the old document.
 * @param {any[]} oldKids
 * @param {any[]} newKids
 */
function restoreInjectedChildren(oldKids, newKids, globalIds) {
  const out = Array.isArray(newKids) ? newKids.slice() : [];
  if (!Array.isArray(oldKids)) return out;
  const have = new Set();
  for (const k of out) have.add(stableStringify(k));
  // Every id already placed anywhere in the merged document, so a wrapper that
  // rewrap() rebuilt around a new anchor (same id, updated inner node) or a
  // built-in node that moved containers is never inserted a second time.
  const placedIds = globalIds || collectIds(out);
  const taken = new Set();
  let anchorIdx = -1;
  let leadingPos = 0;
  for (const oldNode of oldKids) {
    const oid = isPlainObject(oldNode) && typeof oldNode.id === "string" ? oldNode.id : "";
    if (oid) {
      const hitIdx = out.findIndex((k) => isPlainObject(k) && k.id === oid);
      if (hitIdx >= 0) { anchorIdx = hitIdx; continue; }
    }
    const candIds = collectIds(oldNode);
    let collides = false;
    for (const cid of candIds) {
      if (placedIds.has(cid)) { collides = true; break; }
    }
    if (collides) continue;
    const sig = stableStringify(oldNode);
    if (have.has(sig) || taken.has(sig)) continue;
    taken.add(sig);
    const copy = clone(oldNode);
    if (anchorIdx >= 0) {
      const at = anchorIdx + 1;
      out.splice(at, 0, copy);
      anchorIdx = at;
    } else {
      out.splice(leadingPos, 0, copy);
      leadingPos += 1;
    }
    have.add(sig);
    collectIds(copy, placedIds);
  }
  return out;
}

/**
 * Merge a released layout with an existing one.
 * @param {any} oldDoc the layout on disk, possibly carrying third-party injections
 * @param {any} newDoc the layout shipped by the release
 * @returns {any} the merged document, ready to be written out
 */
export function mergeLayoutMagpie(oldDoc, newDoc) {
  const out = mergeTopLevel(oldDoc, newDoc);
  if (!isPlainObject(oldDoc) || !isPlainObject(newDoc)) return out;

  // Known nodes take the new definition; a wrapper the old document put around
  // one is rebuilt around it, and the wrapper's siblings stay where they were.
  // Locate each anchor dynamically in `out` so nested custom wrappers (e.g.
  // an outer wrapper around `sidebar` plus an inner wrapper around
  // `sidebar-footer`) never write into a detached cloned array.
  const oldFound = locateAnchors(oldDoc);
  const wrappedIds = new Set();
  for (const f of oldFound) {
    if (wrappedIds.has(f.id)) continue;
    const target = locateAnchors(out).find((nf) => nf.id === f.id);
    if (!target) continue;
    // Only a custom wrapper counts: when the old anchor already sat directly in
    // a known container (anchor or container id) at the same place, the release's
    // definition stands as-is and there is nothing to rebuild around.
    const oldOwner = f.owner;
    if (!isPlainObject(oldOwner) || typeof oldOwner.id !== "string" || !oldOwner.id) continue;
    if (UPDATE_LAYOUT_ANCHORS.includes(oldOwner.id) || UPDATE_LAYOUT_CONTAINERS.includes(oldOwner.id)) continue;
    if (oldOwner.id === target.owner?.id || findNodeById(out, oldOwner.id)) continue;
    const freshNode = clone(target.node);
    const wrapper = rewrap(oldOwner, f.node, freshNode);
    if (wrapper === freshNode) continue;
    target.parent[target.index] = wrapper;
    wrappedIds.add(f.id);
  }

  // Track every id across the whole merged document so no node is duplicated.
  const globalIds = collectIds(out);

  // Third-party blocks inside known containers go back after their anchor.
  for (const containerId of UPDATE_LAYOUT_CONTAINERS) {
    const oldNode = findNodeById(oldDoc, containerId);
    const oldList = childrenOf(oldNode);
    const holder = findNodeById(out, containerId);
    const newList = childrenOf(holder);
    if (!Array.isArray(oldList) || !Array.isArray(newList)) continue;
    const merged = restoreInjectedChildren(oldList, newList, globalIds);
    if (isPlainObject(holder)) holder.children = merged;
    else replaceListInPlace(out, containerId, merged);
  }
  return out;
}

/** Find the node with a given id anywhere in a document. */
function findNodeById(doc, id) {
  let hit = null;
  const walk = (value) => {
    if (hit || Array.isArray(value) === false && !isPlainObject(value)) return;
    if (Array.isArray(value)) { for (const item of value) walk(item); return; }
    if (!isPlainObject(value)) return;
    if (value.id === id) { hit = value; return; }
    for (const v of Object.values(value)) walk(v);
  };
  walk(doc);
  return hit;
}

/** Replace a container's children list held directly in an array slot. */
function replaceListInPlace(doc, id, list) {
  const walk = (value) => {
    if (!Array.isArray(value) && !isPlainObject(value)) return false;
    if (Array.isArray(value)) { for (const item of value) if (walk(item)) return true; return false; }
    if (value.id === id && Array.isArray(value.children)) { value.children = list; return true; }
    for (const v of Object.values(value)) if (walk(v)) return true;
    return false;
  };
  walk(doc);
}