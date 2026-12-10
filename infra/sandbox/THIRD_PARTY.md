# Third-party software, fonts and data in the sandbox image

Last updated: 2026-12-10 05:48 UTC

This file lists what image 1.4.0 adds to image 1.3.0: every Python package,
system package, font and data set, with its version, licence and size. The
packages that were already in 1.3.0 (numpy, pandas, matplotlib, openpyxl,
pypdf, reportlab, python-docx, python-pptx, qrcode, pillow, lxml, xlsxwriter
and their dependencies) are pinned in `requirements.txt` and are not repeated
here.

## Rules for adding something

- Python packages are wheels only, pinned by version and hash in
  `requirements.txt`. System packages are pinned by version in the
  `Dockerfile` and come from the Debian snapshot of `DEBIAN_SNAPSHOT`
  (`20261123T000000Z`); how to move that date is in ADR 0048, "Updating the
  image's system packages". Data files are pinned by a commit and a SHA-256 each
  (`naturalearth.sha256`).
- Nothing under AGPL, SSPL or a non-commercial licence. Nothing under GPL as
  a linked library. A GPL program would have to run as a separate process
  and get its own note here; there is none.
- LGPL and EPL libraries are accepted when they are loaded as separate shared
  libraries and are not changed. They are marked below.
- Every addition gets a row here with its size.
- A new pin is a release that came out about 14 days earlier or more, so a
  bad release has time to be found and pulled first. These pins were younger
  than that when they were added and are kept as exceptions: cryptography
  51.0.1, pyshp 3.1.11, soupsieve 4.1.4, pyphen 0.19.0 and narwhals 2.30.0.
  Check each again (still published, not pulled, no advisory) before the
  image is published.

## Image size

Measured on a local build for linux/amd64.

| | 1.3.0 | 1.4.0 |
|---|---|---|
| Size shown by `docker images` | 562 MB | 1.35 GB |
| Files in the image, unpacked (`du -sm /`) | 401 MB | 967 MB |
| Download (compressed layers) | 130 MB | 319 MB |

Added per group, unpacked:

| Group | Python packages | System packages, fonts, data | Together |
|---|---|---|---|
| Libraries (analysis, tables, PDF reading, barcodes, Arabic text) | 456.8 MB | | 456.8 MB |
| Fonts (8 Noto files) | | 2.9 MB | 2.9 MB |
| HTML to PDF (WeasyPrint, Pango and what they need) | 19.7 MB | 17.9 MB | 37.6 MB |
| Diagrams (Graphviz and what it needs) | 0.3 MB | 9.3 MB | 9.6 MB |
| Maps (Natural Earth, pyshp, shapely) | 9.7 MB | 38.6 MB | 48.3 MB |
| Compiled bytecode of the new Python packages | 37.5 MB | | 37.5 MB |
| Total | | | about 593 MB |

The group sizes were measured on the installed files before the build's
clean-up steps, so they add up to more than the difference between the two
measured totals above (401 MB to 967 MB). The totals above are the final
image.

The five largest items are scipy (138 MB), duckdb (71 MB), sympy (69 MB),
statsmodels (59 MB) and scikit-learn (46 MB). The test folders inside scipy,
scikit-learn, statsmodels, sympy and networkx take about 110 MB and are
kept, so the packages are exactly what their wheels hold.

## Python packages

Sizes are the installed files without compiled bytecode.

| Package | Version | Licence | Group | Size (MB) |
|---|---|---|---|---|
| arabic-reshaper | 3.1.0 | MIT | Libraries | 0.2 |
| beautifulsoup4 | 4.15.0 | MIT | Libraries | 0.8 |
| brotli | 1.2.1 | MIT | HTML to PDF | 5.2 |
| cffi | 2.1.1 | MIT-0 | HTML to PDF | 1.2 |
| cloudpickle | 3.1.3 | BSD-3-Clause | Libraries | 0.1 |
| cryptography | 51.0.1 | Apache-2.0 OR BSD-3-Clause | Libraries | 15.9 |
| cssselect2 | 0.10.1 | BSD-3-Clause | HTML to PDF | 0.1 |
| duckdb | 2.0.1 | MIT | Libraries | 71.4 |
| formulaic | 1.2.2 | MIT | Libraries | 0.9 |
| graphviz | 0.21 | MIT | Diagrams | 0.3 |
| interface_meta | 2.0.1 | MIT | Libraries | 0.1 |
| jinja2 | 3.1.6 | BSD-3-Clause | Libraries | 1.2 |
| joblib | 1.6.0 | BSD-3-Clause | Libraries | 1.9 |
| markupsafe | 3.0.4 | BSD-3-Clause | Libraries | 0.1 |
| mpmath | 1.3.0 | BSD-3-Clause | Libraries | 4.6 |
| narwhals | 2.30.0 | MIT | Libraries | 4.9 |
| networkx | 3.7 | BSD-3-Clause | Libraries | 16.1 |
| patsy | 1.0.3 | BSD-2-Clause | Libraries | 1.6 |
| pdfminer.six | 20260107 | MIT | Libraries | 9.4 |
| pdfplumber | 0.11.10 | MIT | Libraries | 0.4 |
| pycparser | 3.12 | BSD-3-Clause | HTML to PDF | 0.6 |
| pydyf | 0.13.0 | BSD-3-Clause | HTML to PDF | 0.1 |
| pypdfium2 | 5.15.2 | BSD-3-Clause OR Apache-2.0 (PDFium inside: BSD-3-Clause and Apache-2.0) | Libraries | 9.3 |
| pyphen | 0.19.0 | GPL-2.0-or-later OR LGPL-2.1-or-later OR MPL-1.1 (used under MPL-1.1) | HTML to PDF | 6.3 |
| pyshp | 3.1.11 | MIT | Maps | 0.5 |
| python-barcode | 0.16.1 | MIT | Libraries | 0.5 |
| python-bidi | 0.6.12 | LGPL-3.0-or-later | Libraries | 0.8 |
| scikit-learn | 1.9.1 | BSD-3-Clause | Libraries | 46.0 |
| scipy | 1.18.1 | BSD-3-Clause | Libraries | 138.3 |
| seaborn | 0.13.2 | BSD-3-Clause | Libraries | 2.2 |
| shapely | 2.2.0 | BSD-3-Clause (GEOS inside: LGPL-2.1) | Maps | 9.2 |
| soupsieve | 4.1.4 | MIT | Libraries | 0.5 |
| statsmodels | 0.15.0 | BSD-3-Clause | Libraries | 59.2 |
| sympy | 1.14.0 | BSD-3-Clause | Libraries | 68.9 |
| tabulate | 0.10.0 | MIT | Libraries | 0.3 |
| threadpoolctl | 3.8.0 | BSD-3-Clause | Libraries | 0.2 |
| tinycss2 | 1.5.1 | BSD-3-Clause | HTML to PDF | 0.2 |
| tinyhtml5 | 2.1.0 | MIT | HTML to PDF | 0.5 |
| weasyprint | 70.0 | BSD-3-Clause | HTML to PDF | 2.7 |
| webencodings | 0.6.1 | BSD-3-Clause | HTML to PDF | 0.1 |
| wrapt | 2.5.2 | BSD-2-Clause | Libraries | 1.2 |
| zopfli | 0.4.3 | Apache-2.0 | HTML to PDF | 2.8 |

Notes:

- scipy and scikit-learn wheels carry OpenBLAS (BSD-3-Clause), libgfortran
  and libgomp (GPL-3.0 with the GCC Runtime Library Exception, which allows
  this use) and libquadmath (LGPL-2.1). The numpy wheel in 1.3.0 already
  carried the same runtime libraries.
- shapely's wheel carries GEOS (LGPL-2.1) as a separate shared library.
- python-bidi is LGPL-3.0-or-later. It is a separate extension module,
  loaded at import and not changed.
- pyphen offers three licences; it is used under MPL-1.1. Its hyphenation
  dictionaries carry their own free licences (LGPL, MPL, BSD and similar),
  listed inside the package.
- cryptography's wheel carries OpenSSL (Apache-2.0). It is there because
  pdfminer.six, which pdfplumber uses, needs it for encrypted PDFs.
- geopandas was measured and left out: with pyogrio and pyproj it adds about
  146 MB, against 10 MB for pyshp and shapely, which are enough to draw the
  bundled borders with matplotlib.

## System packages (Debian 12)

Sizes are the installed size Debian reports. The licence is the licence of
the library files in the package.

| Package | Version | Licence | Group | Size (MB) |
|---|---|---|---|---|
| Graphviz files copied from `libgvc6` (see the notes) | 2.42.2-7+deb12u1 | EPL-1.0 | Diagrams | 1.7 |
| fontconfig | 2.14.1-4 | MIT | HTML to PDF | 0.6 |
| fontconfig-config | 2.14.1-4 | MIT | HTML to PDF | 0.5 |
| fonts-dejavu-core | 2.37-6 | Bitstream Vera Fonts licence | HTML to PDF | 2.9 |
| libbrotli1 | 1.0.9-2+deb12u1 | MIT | HTML to PDF | 0.8 |
| libbsd0 | 0.11.7-2 | BSD-3-Clause | Diagrams | 0.2 |
| libcairo2 | 1.16.0-7 | LGPL-2.1 OR MPL-1.1 | Diagrams | 1.3 |
| libcdt5 | 2.42.2-7+deb12u1 | EPL-1.0 | Diagrams | 0.1 |
| libcgraph6 | 2.42.2-7+deb12u1 | EPL-1.0 | Diagrams | 0.1 |
| libdatrie1 | 0.2.13-2+b1 | LGPL-2.1-or-later | HTML to PDF | 0.1 |
| libexpat1 | 2.5.0-1+deb12u5 | MIT | HTML to PDF | 0.4 |
| libfontconfig1 | 2.14.1-4 | MIT | HTML to PDF | 0.6 |
| libfreetype6 | 2.12.1+dfsg-5+deb12u4 | FTL (FreeType licence) | HTML to PDF | 0.9 |
| libfribidi0 | 1.0.8-2.1 | LGPL-2.1-or-later | HTML to PDF | 0.2 |
| libglib2.0-0 | 2.74.6-2+deb12u9 | LGPL-2.1-or-later | HTML to PDF | 4.0 |
| libgraphite2-3 | 1.3.14-1+deb12u1 | LGPL-2.1-or-later OR MPL-1.1 | HTML to PDF | 0.2 |
| libgts-0.7-5 | 0.7.6+darcs121130-5+b1 | LGPL-2.0-or-later | Diagrams | 0.4 |
| libharfbuzz-subset0 | 6.0.0+dfsg-3 | MIT | HTML to PDF | 2.5 |
| libharfbuzz0b | 6.0.0+dfsg-3 | MIT | HTML to PDF | 2.5 |
| libltdl7 | 2.4.7-7~deb12u1 | LGPL-2.1-or-later | Diagrams | 0.4 |
| libpango-1.0-0 | 1.50.12+ds-1 | LGPL-2.0-or-later | HTML to PDF | 0.5 |
| libpangocairo-1.0-0 | 1.50.12+ds-1 | LGPL-2.0-or-later | Diagrams | 0.1 |
| libpangoft2-1.0-0 | 1.50.12+ds-1 | LGPL-2.0-or-later | HTML to PDF | 0.1 |
| libpathplan4 | 2.42.2-7+deb12u1 | EPL-1.0 | Diagrams | 0.1 |
| libpixman-1-0 | 0.42.2-1 | MIT | Diagrams | 1.0 |
| libpng16-16 | 1.6.39-2+deb12u6 | libpng licence | HTML to PDF | 0.4 |
| libthai-data | 0.1.29-1 | LGPL-2.1-or-later | HTML to PDF | 0.6 |
| libthai0 | 0.1.29-1 | LGPL-2.1-or-later | HTML to PDF | 0.1 |
| libx11-6 | 2:1.8.4-2+deb12u2 | MIT | Diagrams | 1.5 |
| libx11-data | 2:1.8.4-2+deb12u2 | MIT | Diagrams | 1.5 |
| libxau6 | 1:1.0.9-1 | MIT | Diagrams | 0.0 |
| libxcb-render0 | 1.15-1 | MIT | Diagrams | 0.2 |
| libxcb-shm0 | 1.15-1 | MIT | Diagrams | 0.1 |
| libxcb1 | 1.15-1 | MIT | Diagrams | 0.3 |
| libxdmcp6 | 1:1.1.2-3 | MIT | Diagrams | 0.1 |
| libxext6 | 2:1.3.4-1+b1 | MIT | Diagrams | 0.1 |
| libxrender1 | 1:0.9.10-1.1 | MIT | Diagrams | 0.1 |

Notes:

- LGPL libraries (Pango, GLib, cairo, FriBidi, libthai, libdatrie,
  graphite2, GTS, libltdl) are the unchanged Debian shared libraries, loaded
  at run time.
- Graphviz is EPL-1.0. `libcdt5`, `libcgraph6` and `libpathplan4` are
  installed as packages. Debian's `libgvc6` package cannot be: it needs
  libgd3, and libgd3 brings libheif1 and libx265-199, which is GPL-2.0. So
  `libgvc6` is installed only in the builder stage, and these unchanged
  files are copied from it: `libgvc.so.6`, the plugins core, dot_layout,
  neato_layout and pango, the `dot` program, and the package's copyright
  file (`/usr/share/doc/libgvc6/copyright`). The gd, webp, xlib and visio
  plugins are not copied. Graphviz draws SVG with its core plugin and PNG
  and PDF with cairo and Pango.
- The Graphviz libraries are loaded into the job's own process by
  `sandbox_tools.dot_to`; the `dot` program is in the image but a job cannot
  start it (a job has no child processes).
- The build fails if a package or a file of libx265, libgd or libheif is in
  the image, and if `dpkg --audit` or `apt-get check` reports a problem.
- The builder stage also installs gcc to compile `pango_threads.c`. Only
  the files named here and the fonts below leave that stage.

## Fonts

From the Debian package `fonts-noto-core` 20201225-1 (SIL Open Font License
1.1). The package holds fonts for every script (42.6 MB installed), so it is
installed only in the builder stage. The eight files below are copied to
`/usr/share/fonts/truetype/noto`, with the package's copyright file in
`/usr/share/doc/fonts-noto-core/copyright`. They are
registered with fontconfig (WeasyPrint, Graphviz) and are in matplotlib's
font list; `sandbox_tools.pdf_fonts()` registers them with reportlab.

| File | Size (MB) |
|---|---|
| NotoNaskhArabic-Bold.ttf | 0.18 |
| NotoNaskhArabic-Regular.ttf | 0.18 |
| NotoSans-Bold.ttf | 0.52 |
| NotoSans-BoldItalic.ttf | 0.53 |
| NotoSans-Italic.ttf | 0.53 |
| NotoSans-Regular.ttf | 0.51 |
| NotoSansArabic-Bold.ttf | 0.25 |
| NotoSansArabic-Regular.ttf | 0.24 |

`fonts-dejavu-core` (Bitstream Vera licence, 2.9 MB) comes in as a
dependency of fontconfig and is listed with the system packages.

## Data

Natural Earth 5.1.2, public domain, from
`github.com/nvkelso/natural-earth-vector` at commit
`f1890d9f152c896d250a77557a5751a93d494776`, each file checked against
`naturalearth.sha256`. Stored in `/opt/naturalearth`.

| File | Size (MB) |
|---|---|
| ne_10m_admin_1_states_provinces.dbf | 15.16 |
| ne_10m_admin_1_states_provinces.shp | 21.00 |
| ne_10m_admin_1_states_provinces.shx | 0.04 |
| ne_50m_admin_0_countries.dbf | 0.79 |
| ne_50m_admin_0_countries.shp | 1.61 |
| ne_50m_admin_0_countries.shx | 0.00 |

- Countries are at 1:50m (242 shapes, 2.4 MB).
- First-level regions are at 1:10m (4,596 shapes, 36.2 MB). The 1:50m file
  is 1.8 MB but holds regions for nine countries only, so it was not used.
- Natural Earth draws de facto borders. They are not official borders, and
  the program prompt tells the model to say so in its answer.

## Our own files in the image

- `sandbox_tools.py`: helpers for jobs (Arabic text, fonts, HTML to PDF and
  PNG, diagrams, maps).
- `libpango_threads.so`, built from `pango_threads.c` (16 kB): makes Pango
  run its two font lookups on the calling thread, so text layout stays
  within a job's limit of 2 processes or threads.
