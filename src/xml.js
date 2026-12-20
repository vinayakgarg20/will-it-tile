// Just enough XML for slide metadata. The same code has to run in Node for the
// tests, where there is no DOMParser.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export const unescapeXml = (text) =>
  text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (whole, name) => {
    if (name[0] !== '#') return ENTITIES[name] ?? whole;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

function attributes(text) {
  const out = {};
  for (const [, name, double, single] of text.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[name] = unescapeXml(double ?? single);
  }
  return out;
}

/** Every element with this local name, in document order: { attrs, inner }. */
export function elements(xml, name) {
  const out = [];
  const open = new RegExp(`<((?:[\\w.-]+:)?${name})((?:\\s+[\\w:.-]+\\s*=\\s*(?:"[^"]*"|'[^']*'))*)\\s*(/?)>`, 'g');
  for (const match of xml.matchAll(open)) {
    const [whole, qualified, attrs, selfClosing] = match;
    let inner = '';
    if (!selfClosing) {
      const start = match.index + whole.length;
      const end = xml.indexOf(`</${qualified}>`, start);
      inner = end < 0 ? '' : xml.slice(start, end);
    }
    out.push({ attrs: attributes(attrs), inner });
  }
  return out;
}
