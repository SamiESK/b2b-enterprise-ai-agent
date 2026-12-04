> **Note (added 2026-12-04 16:52 UTC):** This document was written for QuickMind before the fork on 2026-12-01.
> It is pre-fork reference only. It does not describe the current code: it has no companies, no enterprise routes, no licence, no admin page and no sandbox, and parts of it (consumer plans, the AWS cloud setup, the old sign-in) no longer apply.
> The current product documents are in [docs/product/](product/README.md): the [BRD](product/brd/enterprise-ai-agent-brd.md), the [PRD](product/prd/enterprise-ai-agent.md) and the [SRS](product/prd/srs.md). For anything else, the code is the reference.
>
> Last updated: 2026-12-04 16:52 UTC

# QuickMind — Business Requirements Document (BRD)

> **Status:** Living document — updated progressively as the codebase evolves.
> **Last updated:** 2026-06-13
> **Owner:** Sami Eskirjeh & Ahmad Elesawy (QuickMind is a personal, solo product)
> **Companion document:** [`SRS.md`](./SRS.md) — Software Requirements Specification (technical/functional)

---

## 1. Document Purpose & Scope

This Business Requirements Document captures **why** QuickMind exists, **who** it
serves, **what** business capabilities it must deliver, and the **user workflows**
the product supports. It is the business-and-functional companion to the
[Software Requirements Specification](./SRS.md), which covers the technical
architecture, data model, and system requirements.

- **In scope:** product vision, target market, business goals, stakeholders,
  functional capabilities, user personas, end-to-end user workflows, business
  rules, success metrics, constraints, and risks.
- **Out of scope:** code-level design, API contracts, schema DDL, deployment
  topology — these live in the SRS.

---

## 2. Product Overview

**QuickMind** is an AI-powered command overlay for **Windows and macOS**. It sits
quietly on the desktop as a small floating "pill." With a hotkey, the user can:

- **Speak or type a command** about whatever is on screen — and get an AI answer
  streamed back in place (explain, summarize, rewrite, reply, extract tasks, ask
  anything).
- **Dictate** naturally into any focused application, with context-aware
  formatting and tone (no need to say "period" or "new paragraph").
- **Capture a meeting** (Zoom/Teams/Meet/Slack) and receive structured, AI-written
  notes with speaker attribution.
- Build a **semantic memory** that remembers facts, narratives, and preferences
  across sessions and silently enriches future answers.

The product's core promise is **AI assistance in the flow of work** — no copy-paste
into a separate chat window, no app switching. The AI sees the user's screen (text
via accessibility APIs + a screenshot) and acts where the user already is.

### 2.1 Positioning Statement

> For knowledge workers who move quickly between many applications, **QuickMind**
> is a desktop AI overlay that understands what is on your screen and acts in
> place — unlike chat-window assistants that force you to copy context out and
> paste answers back.

---

## 3. Business Goals & Objectives

| # | Goal | Rationale |
|---|------|-----------|
| G1 | Deliver AI help **without context switching** | The differentiator vs. browser/chat assistants. |
| G2 | **Sub-second perceived latency** for common actions | Dictation fast-path & streaming keep the tool feeling instant. |
| G3 | **Cross-platform** parity (Windows + macOS) | Reach the whole desktop knowledge-worker market. |
| G4 | **Trustworthy & safe to install** | Signed installers, no scary OS warnings, no security-tool (EDR) alerts. |
| G5 | **Privacy-respecting context handling** | Screen content is sensitive; handle, transmit, and store it responsibly. |
| G6 | **Sticky via memory & integrations** | Persistent memory and connected tools increase switching cost and value. |
| G7 | **Operate at sustainable unit economics** | Tiered AI models (cheap background, premium foreground) + usage metering. |

---

## 4. Stakeholders

| Stakeholder | Interest |
|-------------|----------|
| **Product owner / developer** (Sami Eskirjeh & Ahmad Elesawy) | Vision, roadmap, build, sign, ship, support. |
| **End users** (knowledge workers, developers, students) | Faster work, less app-switching, accurate AI. |
| **AI/Infra vendors** (Anthropic, Deepgram, Groq, Voyage AI, Supabase, AWS, Cloudflare R2) | Service consumption; cost drivers. |
| **OAuth integration providers** (Google, Microsoft, Slack, GitHub, etc.) | Data-access partners; compliance with their terms. |
| **Platform gatekeepers** (Microsoft SmartScreen, Apple Gatekeeper/notarization, endpoint EDR vendors) | Install trust & runtime acceptance. |

---

## 5. Target Market & User Personas

QuickMind targets **desktop-first knowledge workers** who keep many apps open and
value speed.

| Persona | Profile | Primary jobs-to-be-done |
|---------|---------|--------------------------|
| **The Operator** | PM / ops / exec assistant living in email, docs, chat | Summarize threads, draft replies, extract action items, capture meetings. |
| **The Builder** | Software engineer / technical user | Explain code/errors on screen, rewrite text, dictate commit messages and docs. |
| **The Communicator** | Sales / support / writer | Tone-shift drafts, reply fast, dictate long-form with clean formatting. |
| **The Researcher / Student** | Reads & synthesizes a lot | Summarize, ask questions about on-screen content, retain notes in memory. |

**Environmental assumptions:** users may run **endpoint security/EDR**; installs
must be **signed and reputable**; some users work under restrictive corporate IT.

---

## 6. Functional Capabilities (Business-Level)

These are the capabilities the business commits to delivering. (Detailed
functional requirements with acceptance criteria are in the SRS.)

### 6.1 Voice & Text Commands
- Invoke via global hotkey; speak or type a request.
- AI reads on-screen **text** (accessibility APIs) **+ a screenshot** for full
  multimodal context.
- Intent is auto-classified (explain / summarize / rewrite / reply / extract
  tasks / general) and the answer streams back live.
- Result can be **copied, pasted, or used to replace the current selection**, and
  the user can ask **follow-up** questions in a short-lived conversation.
- **Multi-app context:** the user can select up to **4** apps/browser tabs to
  include as context, with a fair token budget split between them.

### 6.2 Dictation
- Speak into any focused field; text is inserted with natural punctuation,
  paragraphs, and lists inferred automatically.
- **App-aware tone** (casual in chat apps, formal in mail).
- **Field-context aware** — continues an existing sentence naturally.
- **Two voice modes:** hands-free (toggle) and push-to-talk (hold).
- **Custom dictionary** for names/jargon; **auto-correction** learns from edits.

### 6.3 Meeting Capture
- One action records a meeting (system audio + microphone).
- Real-time transcription with **speaker diarization**; auto-detects meeting end.
- Produces a **summary** with key decisions, action items, topics, and notable
  quotes; user chooses **Keep or Discard** for memory.
- *(Windows first; macOS system-audio capture on the roadmap.)*

### 6.4 Semantic Memory
- Facts, narratives, and preferences are extracted from interactions and stored
  as vector embeddings for **semantic recall**.
- Relevant memory is **silently injected** into future requests; recent activity
  and pinned preferences are always available.
- A **3D memory graph** lets users visualize and manage what's remembered.

### 6.5 QuickDot — Custom Prompt Launcher
- User-defined, reusable prompts ("QuickDot prompts") with names, descriptions,
  optional shortcuts, and per-prompt settings — runnable on demand.

### 6.6 Productivity Surfaces
- **Notes**, **Snippets** (text expansion triggers), **Reminders** (timed,
  surfaced via notifications), and **conversation history**.

### 6.7 Integrations
- OAuth connections to external tools to enrich AI context: **Google** (Calendar,
  Gmail, Drive), **Microsoft** (Outlook, Teams, OneDrive), **Slack**,
  **GitHub**, **Jira**, **Linear**, **Notion**, plus HubSpot, Salesforce, Asana,
  ClickUp, Trello, Dropbox.

### 6.8 Account, Sync & Usage
- Email-based sign-in; conversations, settings, dictionary, snippets, notes,
  QuickDot prompts, and memory **sync to the cloud** and across launches.
- **Per-user daily AI usage** is tracked (basis for limits/plans).
- In-app **support tickets**.

### 6.9 Trust, Updates & Cross-Platform
- **Signed Windows installer** (Azure Trusted Signing) to clear SmartScreen and
  avoid EDR alerts; **macOS hardened runtime** with entitlements.
- **Automatic updates** with in-app download progress and "restart to install."
- Feature parity across Windows and macOS (see SRS §Platform Support matrix).

---

## 7. User Workflows

> Step-by-step flows are refined as the renderer/UX exploration completes; the
> SRS holds the technical sequence diagrams. Below are the business-level flows.

### 7.1 Onboarding
1. User downloads the signed installer and installs (no "unknown publisher"
   warning on a reputable signed build).
2. First launch: the user **signs up / signs in with email + password**, verifies
   via a **one-time passcode** (or uses a social login), with a "remember me"
   option.
3. On macOS, an onboarding step requests **Microphone → Accessibility → Screen
   Recording** in order, explaining each before the OS prompt; the user can defer
   and continue later. A relaunch applies restart-requiring permissions.
4. The floating pill appears; the app can be set to **launch at login**.

> **Pill states** the user will see throughout: *collapsed* (minimal bar),
> *expanded idle* (mic + label), *listening* (animated frequency bars; blue for
> command, dark for dictation), *processing* (shimmer), and *error* (red shake).

### 7.2 Run a Command ("What am I looking at?" / "Reply to this")
1. User presses the **command hotkey**.
2. The pill enters **listening**; QuickMind captures screen text + a screenshot
   (and any **highlighted selection**).
3. User **speaks or types** the request.
4. AI **intent is classified** and the answer **streams** into the mini-strip.
5. User **copies / pastes / replaces the selection**, or asks a **follow-up**.
6. *(Optional)* User opens the **context picker** to add up to 4 apps/tabs as
   extra context before sending.

### 7.3 Dictate into an App
1. User focuses a text field and presses the **dictation hotkey** (hold for
   push-to-talk, or toggle for hands-free).
2. User speaks; transcription streams and is cleaned for tone/formatting.
3. Final text is **pasted into the focused field**, continuing prior text
   naturally.

### 7.4 Capture a Meeting
1. User starts **Meeting Capture** before/at the start of a call.
2. QuickMind records system audio + mic and transcribes with speaker labels.
3. On meeting end (auto-detected or manual stop), an **AI summary** is generated.
4. User reviews and chooses **Keep** (extract to memory) or **Discard**.

### 7.5 Use & Manage Memory
1. Memory accrues automatically from commands and kept meetings.
2. Future answers are silently enriched by relevant memory.
3. User can **visualize** the memory graph and remove items.

### 7.6 Create & Run a QuickDot Prompt
1. User highlights text anywhere; a small **dot** appears beside the selection.
2. Clicking it opens the **QuickDot picker** — built-in prompts (e.g. **Polish**,
   **Prompt Engineer**, **Improve**) plus the user's custom prompts.
3. The chosen prompt runs against the selection; **Read**-type prompts show the
   result inline, **Replace**-type prompts swap the selection in place.
4. Users create custom prompts (name, description, prompt template, optional
   shortcut, read/replace behavior) and can reset to the built-in defaults.

### 7.7 Connect an Integration
1. User opens Integrations and connects a provider via **OAuth**.
2. Tokens are stored **encrypted**; the provider's data can enrich AI context.

### 7.8 Receive Updates & Reminders
1. App checks for updates; an available update shows in the **notification bell**.
2. User clicks **Download**; progress shows; then **Restart to install**.
3. **Reminders** fire at their scheduled time via notifications.

---

## 8. Business Rules

- **BR-1 — Authentication required for cloud features.** Sync, memory, history,
  integrations, and usage require a signed-in account; the pill/strip surfaces
  only appear when logged in.
- **BR-2 — Per-user data isolation.** All stored data is scoped to the owning
  user (enforced in the application and by row-level security).
- **BR-3 — Usage metering.** AI requests are counted per user per day (basis for
  any plan limits).
- **BR-4 — Memory is opt-out per meeting.** Meeting content only becomes long-term
  memory when the user chooses **Keep**.
- **BR-5 — Secrets never ship in the client.** The desktop app talks to the
  server over HTTPS; API keys live server-side. Short-lived tokens (e.g.
  Deepgram) are minted on demand.
- **BR-6 — Integration tokens are encrypted at rest** (AES-256-GCM).
- **BR-7 — Signed distribution.** Production Windows builds are signed under the
  legal identity **Sami Eskirjeh**; macOS builds use a hardened runtime.
- **BR-8 — Context unavailability must be explicit.** If on-screen/tab content
  can't be read, the AI must not fabricate it.

---

## 9. Assumptions & Dependencies

- **Network connectivity** is required for AI features (cloud models).
- **Third-party AI/infra** availability (Anthropic, Deepgram, Groq, Voyage AI,
  Supabase Auth, AWS ECS Fargate + RDS Postgres, Cloudflare R2) — outages
  degrade features.
- **OS permissions** (macOS Accessibility/Screen Recording/Mic) must be granted.
- **OAuth provider terms** govern integration data usage.

---

## 10. Constraints

- **Platform behaviors:** OS-level input/accessibility differences between
  Windows and macOS constrain feature parity (e.g. meeting system-audio capture).
- **Endpoint security/EDR:** the app must avoid behaviors that trigger security
  alerts (motivated the move to a signed native helper instead of PowerShell).
- **Code-signing identity:** Individual (not corporate) Trusted Signing — affects
  SmartScreen reputation warm-up.
- **Cost ceilings:** premium model usage must be balanced against unit economics
  (tiered model strategy, kill switches).
- **Solo maintainership:** scope and support capacity are bounded by a single
  owner.

---

## 11. Success Metrics (KPIs)

| Category | Metric |
|----------|--------|
| Activation | % of new users who complete sign-in and run a first command. |
| Engagement | Daily/weekly active users; commands & dictations per active user. |
| Performance | p50/p95 perceived latency for command response & dictation paste. |
| Reliability | Crash-free sessions; successful auto-update rate. |
| Trust | Install success without SmartScreen/EDR warnings. |
| Retention | 4-week retention; memory & integration adoption (proxy for stickiness). |
| Cost | AI cost per active user; fast-path (non-LLM) dictation ratio. |

---

## 12. Risks & Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| Endpoint security flags app behavior | Blocked installs/runtime | Signed native helper; no PowerShell spawns; signed installer. |
| SmartScreen "unknown publisher" on individual cert | Install drop-off | Azure Trusted Signing (Public Trust); reputation warm-up. |
| AI vendor cost spikes / outages | Margin & availability | Tiered models, kill switches, fallbacks (Groq→Haiku), retries. |
| Sensitive screen content exposure | Privacy/compliance | Server-side secrets, encrypted tokens, RLS, explicit "no fabrication." |
| Native crashes with no diagnostics | Hard-to-fix churn | crashReporter + synchronous boot breadcrumbs (see SRS). |
| Solo bus-factor | Roadmap/support risk | Documentation (this BRD/SRS), automation (CI/CD, auto-update). |

---

## 13. Out of Scope / Future (Roadmap signals)

- macOS **meeting system-audio capture** (currently Windows-first).
- Expanded integration depth (write-back actions, more providers).
- Team/enterprise tiers, admin controls, and SSO (current model is individual).
- Formal pricing/plan tiers (usage metering exists; plans TBD).

---

## 14. Glossary

| Term | Meaning |
|------|---------|
| **Pill / Floating button** | The small always-available launcher on the desktop. |
| **Mini-strip** | The inline panel showing the command response & follow-ups. |
| **Command mode** | Hotkey → speak/type a request about the screen → AI answer. |
| **Dictation** | Speech-to-text inserted into the focused app with smart formatting. |
| **QuickDot** | A user-defined reusable prompt. |
| **Memory** | Extracted facts/narratives/preferences stored as vector embeddings. |
| **Context picker** | UI to select up to 4 apps/tabs as additional AI context. |
| **EDR** | Endpoint Detection & Response (security software on user machines). |
| **UIA** | Windows UI Automation — accessibility API used to read on-screen text. |
| **GSMTC** | Global System Media Transport Controls — Windows media pause/resume. |

---

*Maintenance note: update this document whenever business capabilities, workflows,
or rules change. Keep it in sync with `SRS.md`.*
