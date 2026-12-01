'use strict';
// ── HTML CHARACTER REFERENCES ─────────────────────────────────────────────────
//
// What &rsquo; &#39; &#x2019; &nbsp; stand for. Every named reference of HTML 4
// (what word processors, mail clients and older editors write: &rsquo;
// &ndash; &hellip; &eacute; …), HTML5's &apos; and its upper-case &AMP; &LT;
// &GT; &QUOT; &COPY; &REG; &TRADE;, and numeric references, the 128–159 range
// read as Windows-1252 the way browsers read it (&#146; is ’, not a control
// character). An unknown name is left as it is.
//
// The same file, byte for byte, in the server (server/htmlEntities.js) and the
// desktop (desktop/lib/htmlEntities.js): the desktop reads an app's copied HTML
// with it, the server what a model wrote. server/__tests__/html-entities.test.js
// holds the two equal.
//
// 2026-11-05: "character like ";" or "'" get pasted weirdly". A selection
// copied from Word went to the model as "It&rsquo;s here", and a model that
// writes HTML habits back gives "it&#39;s"; either is pasted as written.

// U+00A0 to U+00FF, in order.
const LATIN1 = (
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr ' +
  'deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest ' +
  'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ' +
  'ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig ' +
  'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml ' +
  'eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'
).split(' ');

const NAMED = Object.create(null);
LATIN1.forEach((name, i) => { NAMED[name] = 0xa0 + i; });
Object.assign(NAMED, {
  quot: 34, amp: 38, apos: 39, lt: 60, gt: 62,
  QUOT: 34, AMP: 38, LT: 60, GT: 62, COPY: 169, REG: 174, TRADE: 8482,
  OElig: 338, oelig: 339, Scaron: 352, scaron: 353, Yuml: 376, fnof: 402, circ: 710, tilde: 732,
  Alpha: 913, Beta: 914, Gamma: 915, Delta: 916, Epsilon: 917, Zeta: 918, Eta: 919, Theta: 920,
  Iota: 921, Kappa: 922, Lambda: 923, Mu: 924, Nu: 925, Xi: 926, Omicron: 927, Pi: 928, Rho: 929,
  Sigma: 931, Tau: 932, Upsilon: 933, Phi: 934, Chi: 935, Psi: 936, Omega: 937,
  alpha: 945, beta: 946, gamma: 947, delta: 948, epsilon: 949, zeta: 950, eta: 951, theta: 952,
  iota: 953, kappa: 954, lambda: 955, mu: 956, nu: 957, xi: 958, omicron: 959, pi: 960, rho: 961,
  sigmaf: 962, sigma: 963, tau: 964, upsilon: 965, phi: 966, chi: 967, psi: 968, omega: 969,
  thetasym: 977, upsih: 978, piv: 982,
  ensp: 8194, emsp: 8195, thinsp: 8201, zwnj: 8204, zwj: 8205, lrm: 8206, rlm: 8207,
  ndash: 8211, mdash: 8212, lsquo: 8216, rsquo: 8217, sbquo: 8218, ldquo: 8220, rdquo: 8221,
  bdquo: 8222, dagger: 8224, Dagger: 8225, bull: 8226, hellip: 8230, permil: 8240, prime: 8242,
  Prime: 8243, lsaquo: 8249, rsaquo: 8250, oline: 8254, frasl: 8260, euro: 8364,
  image: 8465, weierp: 8472, real: 8476, trade: 8482, alefsym: 8501,
  larr: 8592, uarr: 8593, rarr: 8594, darr: 8595, harr: 8596, crarr: 8629,
  lArr: 8656, uArr: 8657, rArr: 8658, dArr: 8659, hArr: 8660,
  forall: 8704, part: 8706, exist: 8707, empty: 8709, nabla: 8711, isin: 8712, notin: 8713,
  ni: 8715, prod: 8719, sum: 8721, minus: 8722, lowast: 8727, radic: 8730, prop: 8733,
  infin: 8734, ang: 8736, and: 8743, or: 8744, cap: 8745, cup: 8746, int: 8747, there4: 8756,
  sim: 8764, cong: 8773, asymp: 8776, ne: 8800, equiv: 8801, le: 8804, ge: 8805, sub: 8834,
  sup: 8835, nsub: 8836, sube: 8838, supe: 8839, oplus: 8853, otimes: 8855, perp: 8869,
  sdot: 8901, lceil: 8968, rceil: 8969, lfloor: 8970, rfloor: 8971, lang: 10216, rang: 10217,
  loz: 9674, spades: 9824, clubs: 9827, hearts: 9829, diams: 9830,
});

// &#128; to &#159; are Windows-1252 in every browser (the HTML standard says
// so): old Word and web text writes &#146; for an apostrophe.
const CP1252 = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021,
  0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d,
  0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

/** A reference, `&` to `;`: named, decimal or hex. */
const REFERENCE_RE = /&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/g;

/**
 * The character a reference's body ("rsquo", "#39", "#x2019") stands for, or
 * null when it is not one: an unknown name, or a number that is no character
 * (zero, half of a surrogate pair, past Unicode).
 */
function referenceChar(body) {
  const b = String(body || '');
  if (b[0] === '#') {
    const hex = b[1] === 'x' || b[1] === 'X';
    const n = parseInt(b.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (!Number.isInteger(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null;
    return String.fromCodePoint(CP1252[n] || n);
  }
  return Object.prototype.hasOwnProperty.call(NAMED, b) ? String.fromCodePoint(NAMED[b]) : null;
}

/** Every reference in `text` as the character it stands for; unknown ones stay. */
function decodeEntities(text) {
  return String(text == null ? '' : text).replace(REFERENCE_RE, (ref, body) => {
    const ch = referenceChar(body);
    return ch == null ? ref : ch;
  });
}

module.exports = { decodeEntities, referenceChar, REFERENCE_RE };
