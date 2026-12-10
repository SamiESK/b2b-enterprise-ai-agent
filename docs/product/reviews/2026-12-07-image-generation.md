# Impact review: image generation and editing

Last updated: 2026-12-07 19:10 UTC

Idea: #174, row in [ideas.md](../ideas.md). Status after this review: reviewed.

## What is wanted and why

Let the agent create a picture from a description (an illustration, an icon,
a cover image for a deck) and make simple edits to a picture the user
attached. Today it can only show stock photos from an image search.

## What exists today

- Image search (`server/imageSearch.js`): stock photos shown in the chat.
- Charts from the sandbox. No model that makes pictures.
- Companies choose their AI provider and model per kind of work, with their
  own key. Not every provider offers an image model.

## Options

| Option | What it is | For | Against |
|---|---|---|---|
| A. Image model of an AI provider | The server calls a provider's image model with the company's key for that provider | Best quality; no server hardware | The description, and for edits the picture, leave the server; a second provider and key where the main one has no image model |
| B. Open model on the company's server | An open image model runs on the server | Nothing leaves the server | Needs a GPU for usable speed; large download; lower quality; more to maintain |
| C. Drawn by code | The sandbox (#182) draws diagrams, maps and simple graphics | No model, nothing leaves the server | Not real illustrations or photos |

Option C comes with #182 and covers diagrams and maps. For real pictures,
option A as a per-company choice is suggested for discussion, with B only
where a company has the hardware and needs it.

## What changes (option A)

### Server
- A new tool, "make a picture", and "edit this picture" for an attached
  image, with size and count caps per answer and per user per day.
- An image provider setting per company beside the existing model choices,
  with its own key. Off when no image provider is set.
- A company switch, off by default.
- The picture is stored as a generated file and can be placed in Word, PDF
  and PowerPoint files by the existing image embedding.
- Usage and cost recorded per picture.
- Generated pictures are labelled as AI-made in the chat and in the file
  details.

### Desktop
- Shows the picture in the chat. Small if #175 (inline pictures) is done
  first.

### Install kit
- Option A: none. Option B: model download, GPU drivers, a new container.

### Docs and tests
- Feature page, switches page, admin guide (provider and key), changelog.
- Tests: switch off; no provider set; caps; refusal passed on plainly; the
  picture embedded in each file type.

## Size and cost

- Work: medium for option A; large for option B.
- AI cost: priced per picture by the provider, noticeably more than a text
  answer. Daily caps per user are needed from the start.
- Option B: GPU memory and tens of GB of disk, to be measured.

## Risks and how they are contained

| Risk | Containment |
|---|---|
| Company text or pictures sent to another provider | Off by default; the admin picks the provider; the feature page says what leaves the server |
| Pictures of real people, logos or unsuitable content | The provider's own safety rules; the refusal is shown as it is; AI-made label |
| Pictures taken as facts (a generated "map" or "chart") | Maps, charts and diagrams go to the sandbox, not the image model; the tool description says so |
| Cost | Per-user daily cap; cost shown in the usage section of the admin page |

## Open questions

- Option A, B or both as a per-company choice?
- Which providers to support first, and can a company use one provider for
  text and another for pictures?
- Is editing attached pictures in the first version, or only creation?
- Does any current server have a GPU?
