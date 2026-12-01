# How QuickMind Stores & Manages User Data

> Working reference for your website's data-handling section. This describes **what the code actually does today**. The last section flags statements you must word carefully before publishing — several common "privacy" phrasings would be *inaccurate* as written, and a couple of behaviors may need a policy/legal decision before you describe them publicly.

---

## 1. The short version (plain-English, website tone)

QuickMind keeps two kinds of things: **your content** (chats, memories, meeting notes, dictionary, snippets, notes, settings) and a small amount of **account and usage data**. Your content is stored in our database so it's available across your devices and survives reinstalls. Some processing — like on-device meeting transcription — happens entirely on your computer. To actually answer you, QuickMind sends the relevant text (and sometimes a screenshot or audio) to specialized AI providers, which process it and return a result. You can delete any item, or your whole account, at any time.

That's the honest headline. The details — and the precise limits of each privacy claim — are below.

---

## 2. What data we store

| Category | What it is | Where it's stored |
|---|---|---|
| **Account & profile** | Email, name, avatar, plan/subscription status | Login identity in **our self-hosted auth server (GoTrue, on AWS)**; a mirror + billing fields in our Postgres `users` table |
| **Conversations & messages** | Your chats/commands and the AI's replies, the app/window each came from, and any result images | Postgres (`conversations`, `messages`) |
| **Memories** | Facts, preferences, and narrative summaries QuickMind extracts from your usage | Postgres (`user_memory`) as text + a semantic vector |
| **Raw text chunks** | Verbatim snippets kept so answers can cite exact source text | Postgres (`memory_chunks`) as text + vector |
| **Meetings** | Full diarized transcript, summary, action items, decisions, quotes | Postgres (`meetings.transcript_json`) |
| **Dictation pairs** | The raw transcript → cleaned-up text of each dictation, plus which app and field | Postgres (`dictation_pairs`) — used to improve the cleanup model |
| **Your customizations** | Dictionary words, snippets, notes, reminders, writing rules, QuickDot prompts, style presets | Postgres, one table each |
| **Settings** | Hotkeys, theme, layout, voice/VAD settings, feature toggles | Postgres (`user_settings`) + locally on your device |
| **Usage analytics** | Command history, words-per-minute, vocabulary, counts | Locally (`qm_stats`) and synced to Postgres |
| **Billing metadata** | Token/second/cost tallies per request (no message text) | Postgres (`usage`, `usage_events`, `usage_transactions`) |
| **Connected-app tokens** | OAuth access/refresh tokens for integrations (Gmail, Slack, etc.) | Postgres (`user_integrations`), **encrypted** |

**Notably, we do NOT store raw audio.** Meeting and dictation audio is transcribed (on-device or by Deepgram) and only the resulting *text* is kept — there is no audio file in the database.

---

## 3. Where it lives: your device vs. the cloud

**Stays on your device (never sent to a server):**
- **Local-mode meeting *audio*.** When meeting transcription is set to "Local," audio is transcribed by an on-device engine (whisper.cpp, or Apple's SpeechAnalyzer on macOS) and the audio never leaves your machine. *(But see §7 — the resulting transcript still goes up.)*
- Your **auth tokens**, stored locally and encrypted at rest by the OS keychain (`safeStorage`).
- A short-lived **recent-dictation buffer** (last few dictations, 2-minute memory-only, never saved).
- A few machine-only preferences (which meeting mode you chose, window position, etc.) that are deliberately not synced.

**Stored in the cloud (our database):**
- Everything in the table above — conversations, memories, meetings, dictionary, snippets, notes, reminders, rules, settings, usage — so it follows you across devices and reinstalls.

**Our database and hosting:** the server runs on **AWS** (ECS Fargate behind a load balancer, `api.tryquickmind.com`); the database is **AWS RDS Postgres** (`qm-production-pg`, Multi-AZ, in private subnets reachable only from the server — with the pgvector extension for semantic search). So all stored user content physically resides in our own Postgres on AWS, processed by our server on AWS. **Authentication is self-hosted too** (GoTrue on AWS, the open-source server behind Supabase Auth): login identity, sign-in tokens and one-time codes live in the same AWS account. Supabase is no longer used (the hosted project was retired on 2026-08-31).

---

## 4. Who processes your data (subprocessors)

To function, QuickMind sends specific data to specialized providers. Each receives only what its job requires.

| Provider | What it does | What it receives |
|---|---|---|
| **OpenRouter** (→ Anthropic, OpenAI, Google Gemini, Meta Llama; hosted on Cerebras/Groq for the fast-reply tier) | All AI answers, dictation cleanup, summaries, memory extraction | Your command/message text, conversation history, on-screen/highlighted text, **screenshots and attached images** (when included), dictation transcripts, your custom dictionary and writing rules. For Anthropic models, requests may also transit Google Vertex / AWS Bedrock as fallback hosts; for the fast-reply tier (dictation cleanup, low-latency replies) the provider order is pinned to **Cerebras → Groq**, so that text is served on their hardware. |
| **Deepgram** | Cloud speech-to-text | **Raw audio** for dictation, and for meetings **only when the mode is "Cloud."** Also your custom dictionary as recognition hints. |
| **Voyage AI** | Text embeddings for semantic memory/search | The text being embedded — memory snippets and search queries (which can include up to ~600 characters of on-screen context) |
| **AWS (auth server)** | Authentication, self-hosted | Email, password hash, name, sign-in tokens, one-time codes — in our own AWS account (GoTrue on ECS, its schema in our RDS Postgres) |
| **Stripe** | Subscription billing | Email, name, and an internal user ID. Card details are entered on Stripe's own hosted page, never touched by our servers |
| **Amazon Web Services (AWS)** | Server hosting (ECS Fargate) and database hosting (RDS Postgres) | All server-processed data passes through it in transit, and all stored content resides in its Postgres |
| **Resend** | Verification email (fallback path) | Recipient email + a 6-digit code |
| **Pexels / Brave** | Photo search (the "show me images" feature) | Only a short search keyword derived from your request — no account data, no screen content |
| **Google (favicon service)** | Fetches site icons for your open browser tabs | The **domains/hostnames of the browser tabs you have open** |
| **Cloudflare R2** | App-update downloads | Nothing from you — it's a one-way download of the app binary |

---

## 5. On-device & privacy features (state these precisely)

These are real differentiators — but each has an exact boundary:

- **On-device meeting transcription.** With Local mode, meeting **audio** is transcribed on your computer and is never uploaded. Correct claim: *"Your meeting audio is transcribed on your device and never leaves it."* Incorrect claim: *"Local meetings are fully private / nothing leaves your device"* — the transcript text and summary are still sent to our servers to generate your notes.
- **Text-first screen context.** QuickMind reads the accessible text of your active window rather than screenshotting by default; it only sends a screenshot when it can't get enough text (roughly under 200 characters). So it minimizes image capture — but screenshots *are* sent to the AI provider when text is thin.
- **Ephemeral speech-to-text keys.** The app never holds a long-lived Deepgram key in production; the server mints short-lived (~5-minute) scoped keys per session.
- **Encrypted connected-app tokens.** OAuth tokens for integrations are encrypted at rest (AES-256-GCM).
- **OS-encrypted local auth tokens.** Your sign-in tokens on the device are stored via the OS secure storage.

---

## 6. Security

- **In transit:** TLS to all providers and the database.
- **At rest — app-level encryption:** only the **connected-app OAuth tokens** are encrypted by our application (AES-256-GCM). Everything else (conversations, memories, transcripts, notes) is stored as normal database columns and protected by the database provider's disk-level encryption — **not** additionally encrypted by us. → *Do not claim "all your data is end-to-end encrypted" or "we can't read your data." That is not accurate.*
- **Auth:** self-hosted GoTrue issuing short-lived JWTs (1 hour) with rotating refresh tokens; tokens verified per request; optional two-step verification (TOTP). Passwords are stored only as hashes in the auth server's own schema, never in the application tables.
- **Isolation:** every content query is scoped to your user ID; row-level security is enabled on the main tables.

---

## 7. Retention & deletion

**You can delete:**
- Any individual item — a memory, conversation, meeting, note, reminder, snippet, dictionary word ("Forget this…" / delete buttons), which hard-deletes it from the database.
- Your **entire account** — this cascades and wipes your conversations, messages, memories, meetings, notes, snippets, dictionary, rules, reminders, settings, and encrypted integration tokens, and deletes your login identity from the auth server too.

**Automatic cleanup:**
- Raw text chunks are pruned after **90 days**.
- Extracted memories are kept **indefinitely** until you delete them.
- Conversations, messages, and meetings are kept until you delete them.
- Short-lived caches (attached images, auth, embeddings) expire in minutes.

**⚠️ What is retained even after you delete your account** (the row survives with your user ID removed):
- **Dictation pairs** (your raw → cleaned dictation text + which app/field) — kept to train the cleanup model.
- **Usage/billing event rows** (metadata only, no message text) — kept for aggregate accounting.

---

## 8. ⚠️ Accuracy flags — read before you publish

These are places where a natural-sounding privacy claim would be **wrong** or needs a decision:

1. **"Audio never leaves your device."** True only for **Local meeting mode's audio**. Dictation audio in the default path **is** sent to Deepgram (cloud). Qualify it: *"In Local meeting mode, your meeting audio is transcribed on-device."*
2. **"Local means private."** Even in Local meeting mode, the **transcript and summary are uploaded** for note generation. And the on-device dictation cleanup path still **logs the transcript to our servers as training data.** Don't imply Local = nothing-leaves.
3. **Dictation text is retained after account deletion.** Your `dictation_pairs` (raw + cleaned text) are kept for model training even after you delete your account. This is a real disclosure/consent question (and likely a GDPR "right to erasure" issue). Decide whether to (a) disclose it, (b) anonymize more aggressively, or (c) stop retaining it — before publishing anything about deletion being complete.
4. **Usage analytics include your actual text.** The synced `qm_stats` contains your **last 100 commands with their full text and the AI's results**, plus a lifetime list of up to **8,000 unique words** you've typed/dictated. If you call this "anonymous usage analytics," that's misleading — it's content.
5. **Screenshots go to third-party AI providers.** When on-screen text is thin, a screenshot of your active window is sent to OpenRouter/Anthropic/etc. Disclose that screen content may be processed by AI subprocessors.
6. **Open-tab domains leak to Google.** The favicon feature sends the hostnames of your open browser tabs to Google. Minor, but it's third-party data sharing — either disclose it or switch to bundled/first-party favicons.
7. **Encryption scope.** Only integration OAuth tokens are app-encrypted at rest. Avoid blanket "encrypted at rest / zero-knowledge" claims.
8. **Groq — no direct call, but your text still reaches it.** The `groq-sdk` dependency is gone and nothing in the shipped code calls Groq's API directly. But the fast-reply tier (`gpt-oss-120b` — dictation cleanup and the low-latency reply path) goes through OpenRouter with the provider order **pinned to `Cerebras,Groq`** (`server/openrouterClient.js`, `OPENROUTER_FAST_PROVIDERS`), so that text is served on Cerebras or Groq hardware. → *"We no longer use Groq" would be wrong in a privacy document.* Name Cerebras and Groq as inference hosts reached **via OpenRouter** — the same way Google Vertex / AWS Bedrock are named for Anthropic models.
9. **Connected apps (Gmail/Slack/Notion).** When you connect an integration, QuickMind reads data from it and that data is then sent to the AI provider to answer you. If your page covers integrations, they deserve their own line in the subprocessor list.

---

*Everything above is drawn from the current codebase. Treat the §8 flags as the priority items — they're where a well-meant marketing sentence could become an inaccurate or non-compliant claim.*
