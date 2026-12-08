# Brand kit

Last updated: 2026-12-07 19:34 UTC
Maintained by: EWP
Status: draft

## What it does
A company sets its brand once: a logo, two colours, two fonts and a short
footer line. Every Word, PDF, PowerPoint and Excel file the agent makes for
that company's people then uses it, without anyone asking for it.

## Who uses it and when
Company admins (or the provider, on the company's behalf) set the kit once
and change it when the brand changes. Members do nothing: the files they ask
for come out with the company look.

## How it works (in plain words)
- One kit per company, kept in the server's database (`company_brand_kits`).
  It holds:
  - a primary colour (headings, the header row of an Excel sheet, table
    headers and the title text in a deck) and an accent colour (key figures,
    callout lines, section slides, the first chart colour), each as `#RRGGBB`;
  - a heading font and a body font, from this list: Calibri, Arial, Verdana,
    Tahoma, Trebuchet MS, Cambria, Georgia, Garamond, Times New Roman,
    Courier New;
  - a logo, PNG or JPEG, up to 1 MB, between 32 and 2000 pixels on each side;
  - a footer line of plain text, up to 100 characters;
  - whether the logo also goes on the other slides of a deck;
  - on or off.
- Every part is optional. A kit with only a colour changes only the colour.
- Fonts: Word, PowerPoint and Excel files name the font and Office shows it,
  because these fonts come with Office. They are not embedded in the file. A
  PDF cannot use them, so it uses the nearest of the three font families
  every PDF reader has: Helvetica for the sans fonts, Times for Cambria,
  Georgia, Garamond and Times New Roman, Courier for Courier New.
  `qm-onprem brand` shows which one a kit gets.
- What each file gets while the kit is on:
  - Word: the logo at the top of the first page, the title and headings in
    the primary colour and heading font, text in the body font, key figures
    and callout lines in the accent colour, the footer line on every page.
  - PDF: the logo at the top of the first page, the title and headings in
    the primary colour, the nearest built-in fonts, key figures and callout
    lines in the accent colour, the footer line on every page.
  - PowerPoint: the logo on the title slide (a white title slide with the
    title in the primary colour), the fonts, the accent colour on section
    slides and lines, the primary colour on table headers, the footer line on
    content slides. With "logo on every slide" the logo is also small in the
    corner of content slides and on the closing slide.
  - Excel: the header row in the primary colour, with white or black text,
    whichever reads better on it.
  - CSV, Markdown and text files have no look, so nothing changes.
- A file's own choices: when a person asks for other colours or fonts in a
  deck, the deck's `theme` wins for those colours and fonts. A table's own
  header colour wins for that table. The logo and the footer line cannot be
  taken off by a file. A footer the file asks for is shown as well as the
  company line, not in place of it.
- With no kit, or a kit that is off, files are exactly what they were before.
- The kit is read when a file is made, for the company of the person who
  asked. A change applies to the next file. Files already made do not change.
- Files made again later: the app asks the server to build a file again
  from chat history (`POST /api/ai/files/rebuild` with the file description),
  so it gets the kit too. Save to Drive and email use the copy kept for 24
  hours, or build it again with the kit.
- What is refused, each with a plain message and nothing stored: a colour
  not written as `#RRGGBB`; a primary colour with less than 4.5 to 1 contrast
  against white, or an accent colour with less than 3 to 1 (the message gives
  the contrast it has); a font not on the list; a footer over 100 characters
  or on more than one line (it is never cut); a logo that is not a PNG or
  JPEG by its content, is damaged, is too large or too small, or is a 16-bit
  PNG. The logo is always an uploaded file. A web address is never fetched.
- Managing it:
  - Company admins: `GET /api/enterprise/brand-kit`, `PUT /brand-kit` (any of
    `primary`, `accent`, `headingFont`, `bodyFont`, `footer`,
    `logoOnEverySlide`, `enabled`; `null` clears a field, `"logo": null`
    takes the logo off), `PUT /brand-kit/logo` (the image file as the request
    body), `DELETE /brand-kit`. Each change is in the admin activity log.
  - The provider: the same under `/api/admin/companies/:id/brand-kit`, or
    `qm-onprem brand` on the server.
- The AI model is not told about the kit, and the kit is never sent to the AI
  provider. The server applies it when it builds the file.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| All | No kit set | | Server part only; a company has the plain look until a kit is set |

## Limits and known issues
- No app screen yet: the kit is set through the API or `qm-onprem brand`.
- A file made again later (Save to Drive or an email after the 24-hour copy
  is gone, or a download from chat history in the app) is built by the
  server with the company's kit as it is at that time. If the kit has
  changed since, the new copy has the new look. If the kit cannot be read,
  the file is still given and a line says it has the plain look.
- The app builds a file from history on the computer only when the server
  cannot be reached. That copy has no kit, and the app says so. The kit is
  not carried in the conversation: a logo can be up to 1 MB and the saved
  file description is sent back to the AI with the conversation.
- Tables in Word and PDF keep their grey header unless the file sets a header
  colour. Chart colours after the first stay as they were.
- Excel gets the header colour only: no logo, fonts or footer.
- A PDF uses the nearest built-in font, not the named one.
- A Word file with a title page has no footer on that page, as before.
- A PowerPoint theme folder on the server (`QM_PPTX_THEME_DIR`) still works;
  the kit is applied on top of it, and the kit's logo and footer replace the
  folder's.
- Company skills (#122) are separate: a Word or Excel template from a skill
  already carries its own look, and the kit is for files built without a
  template.

## Related
- #169, [Files](files.md), [Admin console](admin-console.md)
- ADR 0045 (nothing is cut without a word)
