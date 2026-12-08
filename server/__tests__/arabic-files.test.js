import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require_ = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { generateFile, arabicShare, shapeArabic } = require_(path.resolve(SERVER, 'fileGenerator.js'));
const JSZip = require_('jszip');
const fontkit = require_('fontkit');

const AR_TITLE = 'تقرير الربع الثالث';
const AR_BODY = 'ارتفعت الإيرادات بنسبة 18% في عام 2026.';
const EN_BODY = 'Revenue rose 18% in 2026.';

async function zipText(buffer, name) {
  const zip = await JSZip.loadAsync(buffer);
  return zip.file(name).async('string');
}

async function pdfText(buffer) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: false, disableFontFace: true, verbosity: 0 }).promise;
  const out = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    out.push(tc.items.map((i) => i.str).join(' '));
  }
  return out.join('\n').replace(/\s+/g, ' ').trim();
}

const words = (s) => s.replace(/[.%]/g, ' ').split(/\s+/).filter(Boolean);

describe('the share of Arabic letters decides whether text is mainly Arabic', () => {
  it('counts letters only, not digits, spaces or punctuation', () => {
    expect(arabicShare(AR_BODY)).toBe(1);
    expect(arabicShare(EN_BODY)).toBe(0);
    expect(arabicShare('2026 - 18%')).toBe(0);
    expect(arabicShare('تقرير الربع الثالث Q3')).toBeGreaterThan(0.5);
    expect(arabicShare('the Q3 report تقرير')).toBeLessThan(0.5);
  });
});

describe('Word files with Arabic', () => {
  const spec = {
    type: 'docx', direction: 'auto', title: AR_TITLE,
    sections: [
      { heading: 'الملخص', body: `${AR_BODY}\n- نقطة أولى\n${EN_BODY}`, table: { headers: ['المنطقة', 'المبيعات'], rows: [['الشمال', '1200']] } },
    ],
  };

  it('a mainly Arabic paragraph is right-to-left, its Arabic runs are marked right-to-left with an Arabic font and language, and the Arabic table is mirrored', async () => {
    const xml = await zipText((await generateFile(spec)).buffer, 'word/document.xml');
    const paras = xml.split('<w:p>').slice(1);
    const ar = paras.find((p) => p.includes('ارتفعت'));
    const en = paras.find((p) => p.includes('Revenue rose'));
    expect(ar).toContain('<w:bidi/>');
    expect(ar).toContain('<w:rtl/>');
    expect(ar).toMatch(/<w:rFonts w:cs="Arial"\/>/);
    expect(ar).toMatch(/<w:lang w:bidi="ar-SA"\/>/);
    expect(en).not.toContain('<w:bidi/>');
    expect(en).not.toContain('<w:rtl/>');
    expect(paras.find((p) => p.includes(AR_TITLE))).toContain('<w:bidi/>');
    expect(xml).toContain('<w:bidiVisual/>');
  });

  it('without a direction the file is as before: nothing right-to-left', async () => {
    const xml = await zipText((await generateFile({ ...spec, direction: undefined })).buffer, 'word/document.xml');
    expect(xml).not.toMatch(/<w:bidi\/>|<w:rtl\/>|<w:bidiVisual\/>|w:bidi="ar-SA"/);
  });
});

describe('PowerPoint files with Arabic', () => {
  const spec = {
    type: 'pptx', direction: 'auto', title: AR_TITLE,
    slides: [{ title: 'الملخص', bullets: [AR_BODY, EN_BODY, 'تقرير الربع الثالث Q3 report'], table: { headers: ['المنطقة', 'Sales'], rows: [['الشمال', '1200']] } }],
  };
  const runs = (xml) => [...xml.matchAll(/<a:r>([\s\S]*?)<\/a:r>/g)].map((m) => ({ props: (m[1].match(/<a:rPr[^>]*\/>|<a:rPr[\s\S]*?<\/a:rPr>/) || [''])[0], text: (m[1].match(/<a:t>([\s\S]*?)<\/a:t>/) || [null, ''])[1] }));

  it('Arabic runs use Arial and the Arabic language; English runs, even in the same paragraph, keep the theme font', async () => {
    const f = await generateFile(spec);
    const all = [...runs(await zipText(f.buffer, 'ppt/slides/slide1.xml')), ...runs(await zipText(f.buffer, 'ppt/slides/slide2.xml'))];
    const ar = all.filter((r) => /[\u0600-\u06FF]/.test(r.text));
    const en = all.filter((r) => /[A-Za-z]/.test(r.text));
    expect(ar.length).toBeGreaterThan(4);
    for (const r of ar) {
      expect(r.props, r.text).toContain('lang="ar-SA"');
      expect(r.props, r.text).toContain('<a:latin typeface="Arial"');
      expect(r.props, r.text).toContain('<a:cs typeface="Arial"');
    }
    expect(en.map((r) => r.text)).toEqual(expect.arrayContaining(['Revenue rose 18% in 2026.', ' Q3 report', 'Sales']));
    for (const r of en) {
      expect(r.props, r.text).not.toContain('Arial');
      expect(r.props, r.text).not.toContain('ar-SA');
    }
    expect(all.find((r) => r.text === 'تقرير الربع الثالث')).toBeTruthy();
  });

  it('a paragraph split into Arabic and English runs keeps one set of paragraph settings, first, as PowerPoint requires', async () => {
    const f = await generateFile(spec);
    const zip = await JSZip.loadAsync(f.buffer);
    for (const n of Object.keys(zip.files).filter((x) => /^ppt\/slides\/slide\d+\.xml$/.test(x))) {
      const xml = await zip.file(n).async('string');
      for (const [, inner] of xml.matchAll(/<a:p>([\s\S]*?)<\/a:p>/g)) {
        const at = [...inner.matchAll(/<a:pPr\b/g)].map((m) => m.index);
        expect(at.length, `${n}: ${inner.slice(0, 120)}`).toBeLessThanOrEqual(1);
        if (at.length) expect(at[0], n).toBe(0);
      }
    }
    const mixed = (await zip.file('ppt/slides/slide2.xml').async('string')).match(/<a:p>(?:(?!<\/a:p>)[\s\S])*Q3 report[\s\S]*?<\/a:p>/)[0];
    expect(mixed).toMatch(/^<a:p><a:pPr rtl="1"/);
    expect((mixed.match(/<a:r>/g) || []).length).toBe(2);
  });

  it('Arabic paragraphs are right-to-left and right-aligned, with the Arabic language; English ones are not', async () => {
    const f = await generateFile(spec);
    const slide = await zipText(f.buffer, 'ppt/slides/slide2.xml');
    const paras = slide.split('<a:p>').slice(1);
    const ar = paras.find((p) => p.includes('ارتفعت'));
    const en = paras.find((p) => p.includes('Revenue rose'));
    expect(ar).toMatch(/rtl="1"/);
    expect(ar).toMatch(/algn="r"/);
    expect(ar).toContain('lang="ar-SA"');
    expect(en).not.toMatch(/rtl="1"/);
    expect(en).not.toContain('lang="ar-SA"');
    expect(await zipText(f.buffer, 'ppt/slides/slide1.xml')).toMatch(/rtl="1"/);
  });

  it('a deck with no Arabic is not opened again after it is made, even when the switch is on', async () => {
    const open = vi.spyOn(JSZip, 'loadAsync');
    try {
      await generateFile({ type: 'pptx', direction: 'auto', title: 'Q3 report', slides: [{ title: 'Summary', body: 'Revenue **rose** 18%', table: { headers: ['Region', 'Sales'], rows: [['North', '1200']] } }] });
      expect(open).not.toHaveBeenCalled();
      await generateFile(spec);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      open.mockRestore();
    }
  });

  it('without a direction no slide is right-to-left', async () => {
    const f = await generateFile({ ...spec, direction: undefined });
    const zip = await JSZip.loadAsync(f.buffer);
    for (const n of Object.keys(zip.files).filter((x) => /^ppt\/slides\/slide\d+\.xml$/.test(x))) {
      expect(await zip.file(n).async('string'), n).not.toMatch(/rtl="1"|lang="ar-SA"/);
    }
  });
});

describe('Excel files with Arabic', () => {
  const spec = {
    type: 'xlsx', direction: 'auto',
    sheets: [
      { name: 'المبيعات', headers: ['المنطقة', 'المبيعات'], rows: [['الشمال', 1200], ['الجنوب', 900]] },
      { name: 'Sales', headers: ['Region', 'Sales'], rows: [['North', 1200]] },
    ],
  };

  it('a mainly Arabic sheet is shown right-to-left and its Arabic cells read right-to-left; an English sheet is not', async () => {
    const f = await generateFile(spec);
    const s1 = await zipText(f.buffer, 'xl/worksheets/sheet1.xml');
    const s2 = await zipText(f.buffer, 'xl/worksheets/sheet2.xml');
    expect(s1).toMatch(/<sheetView[^>]*rightToLeft="1"/);
    expect(s2).not.toMatch(/rightToLeft="1"/);
    const styles = await zipText(f.buffer, 'xl/styles.xml');
    expect(styles).toMatch(/readingOrder="2"/);
  });

  it('without a direction no sheet is right-to-left', async () => {
    const f = await generateFile({ ...spec, direction: undefined });
    expect(await zipText(f.buffer, 'xl/worksheets/sheet1.xml')).not.toMatch(/rightToLeft="1"/);
    expect(await zipText(f.buffer, 'xl/styles.xml')).not.toMatch(/readingOrder/);
  });
});

describe('PDF files with Arabic', () => {
  const spec = {
    type: 'pdf', direction: 'auto', title: AR_TITLE,
    sections: [{ heading: 'الملخص', body: `${AR_BODY}\n${EN_BODY}`, table: { headers: ['المنطقة', 'المبيعات'], rows: [['الشمال', '1200']] } }],
  };

  it('the Arabic text reads back from the PDF in its own order, numbers included, with the Arabic font embedded', async () => {
    const f = await generateFile(spec);
    const raw = f.buffer.toString('latin1');
    expect(raw).toMatch(/NotoNaskhArabic/);
    const text = await pdfText(f.buffer);
    for (const w of [...words(AR_TITLE), ...words(AR_BODY), 'الشمال', '1200']) expect(text, w).toContain(w);
    expect(text).toContain('2026');
    expect(text).toContain('Revenue rose 18% in 2026.');
    const at = (w) => text.indexOf(w);
    expect(at('ارتفعت')).toBeLessThan(at('الإيرادات'));
    expect(at('الإيرادات')).toBeLessThan(at('بنسبة'));
    expect(at('بنسبة')).toBeLessThan(at('عام'));
  });

  it('Arabic letters are drawn in their joined forms, each one its own glyph in the embedded font, so they read back as letters', () => {
    expect(shapeArabic('تقرير')).toBe('\uFE97\uFED8\uFEAE\uFEF3\uFEAE');
    expect(shapeArabic('لأحمد')).toBe('\uFEF7\uFEA3\uFEE4\uFEAA');
    expect(shapeArabic('الإيرادات')).toBe('\uFE8D\uFEF9\uFEF3\uFEAE\uFE8D\uFEA9\uFE8D\uFE95');
    expect(shapeArabic('مُحَمَّد')).toBe('\uFEE3\u064F\uFEA4\u064E\uFEE4\u064E\u0651\uFEAA');
    expect(shapeArabic('Q3 ٢٠٢٦')).toBe('Q3 ٢٠٢٦');
    const font = fontkit.openSync(path.resolve(SERVER, 'assets/fonts/NotoNaskhArabic-Regular.ttf'));
    const run = font.layout(shapeArabic('تقرير الإيرادات لأحمد'), { ccmp: false });
    expect(run.glyphs.some((g) => /dot/.test(g.name || ''))).toBe(false);
    expect(run.glyphs.every((g) => g.id !== 0)).toBe(true);
    expect(run.direction).toBe('rtl');
  });

  it('an English PDF without a direction is made as before, with the built-in font only', async () => {
    const f = await generateFile({ type: 'pdf', title: 'Q3', sections: [{ heading: 'Summary', body: EN_BODY }] });
    expect(f.buffer.toString('latin1')).not.toMatch(/NotoNaskhArabic/);
    expect(await pdfText(f.buffer)).toContain('Revenue rose 18% in 2026.');
  });

  it('a copy of the module without the font folder, as the desktop app stages it, still makes the PDF, as before', async () => {
    const { mkdtempSync, copyFileSync, rmSync } = require_('node:fs');
    const tmp = mkdtempSync(path.join(SERVER, '.staged-filegen-'));
    try {
      for (const f of ['fileGenerator.js', 'fileSpecGuard.js', 'diagramLayout.js', 'pptxTheme.js']) copyFileSync(path.resolve(SERVER, f), path.join(tmp, f));
      const staged = require_(path.join(tmp, 'fileGenerator.js'));
      const f = await staged.generateFile(spec);
      expect(f.buffer.subarray(0, 5).toString()).toBe('%PDF-');
      expect(f.buffer.toString('latin1')).not.toMatch(/NotoNaskhArabic/);
      const docx = await staged.generateFile({ ...spec, type: 'docx' });
      expect(await zipText(docx.buffer, 'word/document.xml')).toContain('<w:bidi/>');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('the font files ship with their licence and are the pinned release', () => {
    const crypto = require_('node:crypto');
    const sha = (f) => crypto.createHash('sha256').update(readFileSync(path.resolve(SERVER, 'assets/fonts', f))).digest('hex');
    expect(sha('NotoNaskhArabic-Regular.ttf')).toBe('c34fdbd98af4dbc45ca192a23d2eeb77032add83086f5fe32957d23b3f36b221');
    expect(sha('NotoNaskhArabic-Bold.ttf')).toBe('380ac34b249d336e1a43c21053df440594e1e3db8f75fabd4d85b649ca1ea4c6');
    expect(readFileSync(path.resolve(SERVER, 'assets/fonts/OFL-NotoNaskhArabic.txt'), 'utf8')).toMatch(/SIL Open Font License, Version 1\.1/);
  });
});
