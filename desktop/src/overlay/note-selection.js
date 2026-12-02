
const BLOCK = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'PRE', 'DIV']);
const LIST = /^(UL|OL)$/;

function nodeAt(container, offset, atStart) {
  if (container.nodeType === 1 && container.childNodes.length) {
    const i = atStart ? offset : offset - 1;
    return container.childNodes[Math.max(0, Math.min(container.childNodes.length - 1, i))] || container;
  }
  return container;
}

function closestIn(node, root, test) {
  for (let n = node; n && n !== root; n = n.parentNode) if (n.nodeType === 1 && test(n)) return n;
  return null;
}

function topChild(node, root) {
  let n = node;
  while (n && n.parentNode && n.parentNode !== root) n = n.parentNode;
  return n && n.parentNode === root ? n : null;
}

function parse(doc, html) {
  const tmp = doc.createElement('div');
  tmp.innerHTML = html == null ? '' : String(html);
  return tmp;
}

export function selectionPiece(range, root) {
  const doc = root.ownerDocument;
  const a = nodeAt(range.startContainer, range.startOffset, true);
  const b = nodeAt(range.endContainer, range.endOffset, false);

  const blockA = closestIn(a, root, (e) => BLOCK.has(e.tagName));
  const blockB = closestIn(b, root, (e) => BLOCK.has(e.tagName));
  if (blockA && blockA === blockB) {
    const holder = doc.createElement('div');
    holder.appendChild(range.cloneContents());
    return {
      kind: 'inline',
      holder,
      valid: () => range.startContainer.isConnected && range.endContainer.isConnected && root.contains(range.startContainer),
      replace(html) {
        const tmp = parse(doc, html);
        const one = tmp.children.length === 1 && tmp.firstElementChild.tagName === 'P';
        const frag = doc.createDocumentFragment();
        for (const n of [...(one ? tmp.firstElementChild.childNodes : tmp.childNodes)]) frag.appendChild(n);
        range.deleteContents();
        range.insertNode(frag);
      },
    };
  }

  const liA = closestIn(a, root, (e) => e.tagName === 'LI');
  const liB = closestIn(b, root, (e) => e.tagName === 'LI');
  if (liA && liB && liA.parentNode === liB.parentNode && LIST.test(liA.parentNode.tagName)) {
    const list = liA.parentNode;
    const items = [];
    for (let n = liA; n; n = n.nextElementSibling) { items.push(n); if (n === liB) break; }
    const holder = doc.createElement('div');
    const wrap = doc.createElement(list.tagName);
    for (const li of items) wrap.appendChild(li.cloneNode(true));
    holder.appendChild(wrap);
    return {
      kind: 'items',
      holder,
      valid: () => items.every((li) => li.parentNode === list) && root.contains(list),
      replace(html) {
        const tmp = parse(doc, html);
        let lis;
        if (tmp.children.length === 1 && LIST.test(tmp.firstElementChild.tagName)) {
          lis = [...tmp.firstElementChild.children];
        } else {
          lis = [...tmp.children].flatMap((el) => (LIST.test(el.tagName) ? [...el.children] : [el]))
            .filter((el) => el.textContent.trim() || el.querySelector('img'))
            .map((el) => {
            if (el.tagName === 'LI') return el;
            const li = doc.createElement('li');
            li.innerHTML = el.innerHTML;
            return li;
          });
        }
        for (const li of lis) list.insertBefore(li, items[0]);
        for (const li of items) li.remove();
      },
    };
  }

  const topA = topChild(a, root);
  const topB = topChild(b, root);
  const blocks = [];
  if (topA && topB) {
    for (let n = topA; n; n = n.nextSibling) { blocks.push(n); if (n === topB) break; }
  }
  if (!blocks.length || blocks[blocks.length - 1] !== topB) {
    return { kind: 'none', holder: doc.createElement('div'), valid: () => false, replace() {} };
  }
  const holder = doc.createElement('div');
  for (const n of blocks) holder.appendChild(n.cloneNode(true));
  return {
    kind: 'blocks',
    holder,
    valid: () => blocks.every((n) => n.parentNode === root),
    replace(html) {
      const tmp = parse(doc, html);
      for (const n of [...tmp.childNodes]) root.insertBefore(n, blocks[0]);
      for (const n of blocks) n.remove();
    },
  };
}
