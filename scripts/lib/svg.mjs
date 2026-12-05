/**
 * Minimal SVG DOM for the phinger-cursors build.
 *
 * The sprites exported from the Figma document are well-formed, statically
 * styled SVG (no scripts, no external references). That is all this parser
 * needs to support. Elements are represented as plain objects:
 *
 *   { type: 'element', tag: 'path', attrs: { d: '...' }, children: [] }
 *   { type: 'text', value: '...' }
 */

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeEntities(value) {
  return value.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X'
        ? parseInt(entity.slice(2), 16)
        : parseInt(entity.slice(1), 10);
      return String.fromCodePoint(code);
    }
    if (entity in ENTITIES) return ENTITIES[entity];
    return match;
  });
}

function encodeEntities(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Parse an SVG document into an element node with `tag: 'svg'`.
 * Comments, the XML declaration and doctypes are dropped.
 */
export function parseSvg(text) {
  let index = 0;
  const length = text.length;

  const root = { type: 'element', tag: '#document', attrs: {}, children: [] };
  const stack = [root];

  function fail(message) {
    throw new Error(`SVG parse error at offset ${index}: ${message}`);
  }

  function skipWhitespace() {
    while (index < length && /\s/.test(text[index])) index += 1;
  }

  function parseName() {
    const start = index;
    while (index < length && /[^\s/>=]/.test(text[index])) index += 1;
    if (index === start) fail('expected a name');
    return text.slice(start, index);
  }

  function parseAttributes() {
    const attrs = {};
    for (;;) {
      skipWhitespace();
      if (index >= length) fail('unexpected end of tag');
      const char = text[index];
      if (char === '>' || char === '/') break;
      const name = parseName();
      skipWhitespace();
      if (text[index] !== '=') {
        attrs[name] = '';
        continue;
      }
      index += 1;
      skipWhitespace();
      const quote = text[index];
      if (quote !== '"' && quote !== "'") fail('expected quoted attribute value');
      index += 1;
      const valueStart = index;
      while (index < length && text[index] !== quote) index += 1;
      if (index >= length) fail('unterminated attribute value');
      attrs[name] = decodeEntities(text.slice(valueStart, index));
      index += 1;
    }
    return attrs;
  }

  function parseText() {
    const start = index;
    while (index < length && text[index] !== '<') index += 1;
    const value = decodeEntities(text.slice(start, index));
    stack[stack.length - 1].children.push({ type: 'text', value });
  }

  while (index < length) {
    if (text[index] !== '<') {
      parseText();
      continue;
    }

    if (text.startsWith('<!--', index)) {
      const end = text.indexOf('-->', index + 4);
      if (end === -1) fail('unterminated comment');
      index = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', index)) {
      const end = text.indexOf(']]>', index + 9);
      if (end === -1) fail('unterminated CDATA section');
      stack[stack.length - 1].children.push({ type: 'text', value: text.slice(index + 9, end) });
      index = end + 3;
      continue;
    }
    if (text.startsWith('<?', index) || text.startsWith('<!', index)) {
      const end = text.indexOf('>', index);
      if (end === -1) fail('unterminated declaration');
      index = end + 1;
      continue;
    }

    // Regular start or end tag.
    index += 1;
    skipWhitespace();
    const isEndTag = text[index] === '/';
    if (isEndTag) index += 1;
    const tag = parseName();
    if (isEndTag) {
      skipWhitespace();
      if (text[index] !== '>') fail(`malformed end tag </${tag}>`);
      index += 1;
      const open = stack.pop();
      if (open.tag !== tag) fail(`mismatched end tag </${tag}>, expected </${open.tag}>`);
      continue;
    }

    const attrs = parseAttributes();
    const selfClosing = text[index] === '/';
    if (selfClosing) index += 1;
    if (text[index] !== '>') fail('malformed start tag');
    index += 1;

    const element = { type: 'element', tag, attrs, children: [] };
    stack[stack.length - 1].children.push(element);
    if (!selfClosing) stack.push(element);
  }

  if (stack.length !== 1) fail('unclosed element');
  return root.children.find((node) => node.type === 'element' && node.tag === 'svg');
}

const VOID_TAGS = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polygon', 'polyline', 'use', 'stop']);

export function serializeSvg(node) {
  if (node.type === 'text') return encodeEntities(node.value);
  const attrs = Object.entries(node.attrs)
    .map(([name, value]) => (value === '' ? ` ${name}` : ` ${name}="${encodeEntities(String(value))}"`))
    .join('');
  if (node.children.length === 0 && (VOID_TAGS.has(node.tag) || node.tag === 'svg')) {
    return node.tag === 'svg'
      ? `<svg${attrs}></svg>`
      : `<${node.tag}${attrs}/>`;
  }
  const inner = node.children.map(serializeSvg).join('');
  return `<${node.tag}${attrs}>${inner}</${node.tag}>`;
}

/** Depth-first search for an element by its `id` attribute. */
export function findById(node, id) {
  if (node.type !== 'element') return null;
  if (node.attrs.id === id) return node;
  for (const child of node.children) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

/** Wrap an element in a fresh `<g>` carrying the given transform. */
export function wrapWithTransform(element, transform) {
  const wrapper = {
    type: 'element',
    tag: 'g',
    attrs: { transform },
    children: [element],
  };
  if (element.parent) {
    const siblings = element.parent.children;
    siblings[siblings.indexOf(element)] = wrapper;
  }
  element.parent = wrapper;
  return wrapper;
}

/** Attach parent references to every element in the tree. */
export function linkParents(node, parent = null) {
  node.parent = parent;
  for (const child of node.children ?? []) {
    if (child.type === 'element') linkParents(child, node);
  }
  return node;
}

/**
 * Build a standalone SVG document containing only the given elements plus
 * everything inside `<defs>` (clip paths and masks stay resolvable).
 * Used to measure the bounding box of a single part (hotspot alignment,
 * spinner rotation center, left-handed icon un-mirroring).
 */
export function documentForElements(root, elements) {
  const attrs = { ...root.attrs };
  const inner = [];
  for (const child of root.children) {
    if (child.type !== 'element') continue;
    if (child.tag === 'defs') inner.push(serializeSvg(child));
  }
  for (const element of elements) inner.push(serializeSvg(element));
  return `<svg xmlns="http://www.w3.org/2000/svg" ${Object.entries(attrs)
    .filter(([name]) => name !== 'xmlns')
    .map(([name, value]) => `${name}="${encodeEntities(String(value))}"`)
    .join(' ')}>${inner.join('')}</svg>`;
}
