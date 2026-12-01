# QuickMind

**You do the talking. QuickMind does the typing.**

QuickMind is a desktop AI assistant that turns a professional's workday conversations into finished writing — meeting notes, follow-up emails, CRM updates, and documents — drafted before they've switched tabs. It lives at the OS level on Mac and Windows: it types anywhere, hears every meeting, sees what's on screen, and remembers everything it's learned about how you work.

---

## 1. The problem

Client-facing professionals spend their day *talking* — and their evenings *typing about what they talked about*.

Every meeting generates homework: notes to file, a recap to send, action items to track, a CRM to update, a proposal to draft. Every quick thought becomes a Slack message, an email, a comment — typed by hand, one at a time. For someone with 10–25 client conversations a week, this **conversation-to-writing tax runs 5–10 hours weekly**, and for people who bill their time, those are directly unbillable hours.

The existing tools each solve one slice, so the target customer already pays for two or three and glues them together manually:

- **Otter / Granola** ($17–18/mo) — meeting notes, nothing else.
- **Wispr Flow** ($15/mo) — dictation, nothing else.
- **ChatGPT Plus** ($20/mo) — drafting, but blind: no meetings, no screen, no memory of your workday, and everything is copy-paste.

Nobody sells the *whole loop*: hear the conversation → capture the context → produce the finished writing → put it where it goes. That loop is the product.

## 2. Who it's for (ICP)

**Primary: independent client-services professionals.** Consultants, fractional executives, agency owners, freelance strategists, independent recruiters.

Why exactly them:

- **The pain is their whole day.** 10–25 client conversations a week, each generating written follow-through. The tax is not an annoyance; it's their margin.
- **They own their wallet.** No IT department, no procurement, no security review. A $20/month decision is made in one evening by one person.
- **The ROI is legible.** One reclaimed billable hour a week pays for the product 10× over. This is a tool that competes with lost revenue, not with a nice-to-have budget.
- **They're findable.** They congregate in known communities (LinkedIn, freelance/consulting subreddits and Slack groups, niche newsletters) and buy on peer recommendation — a bootstrappable channel.

**Explicitly not the launch ICP:** enterprises (compliance and procurement kill solo founders), software developers (won't pay; ChatGPT overlap), medical/legal (real dictation demand, but BAA/compliance requirements are a later chapter — noted as expansion, not ignored).

## 3. The one-liner

> **QuickMind turns your workday's conversations into finished writing — notes, recaps, and follow-ups — before you've switched tabs.**

Elevator version: *"You spend your day in client calls and your evenings writing about them. QuickMind sits on your desktop, listens when you ask it to, types wherever your cursor is, and hands you the recap, the follow-up email, and the updated notes while the meeting is still warm. It's the meeting-notes app, the dictation app, and the AI assistant — as one tool that actually knows your workday."*

## 4. The product (what exists today — not a roadmap)

A functioning, cross-platform (Windows + macOS) desktop application:

- **System-wide dictation** with AI cleanup and a personal vocabulary — client names, industry jargon, product terms transcribe correctly. Types into *any* app, formatted to match what's already in the field.
- **Meeting capture** — live transcription with speaker labels, structured notes (summary, decisions, action items), and one-click "remember this" that feeds the memory system.
- **Screen-aware assistant** — hotkey summons AI that reads what's on screen (documents, email threads, browser tabs, PDFs) and answers or drafts in context. Multiple frontier models, auto-routed per question.
- **Persistent memory** — facts, preferences, and history accumulate per user with vector retrieval; the assistant gets more useful every week it's used.
- **QuickDot** — select any text anywhere, transform it in place (rewrite, fix, translate).
- **The unglamorous parts that make it real:** per-user cost metering and quotas, background job queuing, prompt-cache-optimized model routing, cross-device sync, native window management with polished animation. Unit costs are measured, not guessed.

## 5. Why now

1. **The economics just flipped.** Measured (not estimated) COGS for a typical paying user: **$6–10/month** including all AI, transcription, and infrastructure — a 60–75% gross margin at a $25 price that was impossible two years ago and improves every quarter as model prices fall.
2. **STT crossed the quality threshold.** Deepgram-class accuracy with custom vocabulary makes dictation genuinely faster than typing for most prose.
3. **The category is being validated from above.** Apple Intelligence and Copilot are teaching every computer user to expect an OS-level assistant — while serving the *general* case. The client-work loop (meetings → memory → finished writing) is exactly the depth platform vendors don't build.

## 6. Competition, honestly

| | Meetings | Dictation | Screen context | Memory | Types anywhere | Price |
|---|---|---|---|---|---|---|
| **QuickMind** | ✅ | ✅ + custom vocab | ✅ | ✅ | ✅ | $25 |
| Granola / Otter | ✅ | — | — | — | — | $18 / $17 |
| Wispr Flow | — | ✅ | — | — | ✅ | $15 |
| ChatGPT desktop | — | voice chat only | partial | chat memory | — | $20 |
| Apple Intelligence / Copilot | — | OS-basic | partial | shallow | partial | bundled |
| Littlebird | ✅ | — | ✅ always-on | ✅ | — | $17 · free tier |
| HeyClicky | — | — | ✅ | — | — | $20 · free tier |

**The two closest are Littlebird and HeyClicky** — both screen-aware Mac assistants, not single-feature tools, so they get a straight comparison:

- **Littlebird** (~$11M raised) is the nearest on paper: always-on "recall" that reads every app, transcribes meetings, and builds persistent memory. But it *watches continuously* — QuickMind is **on-demand** (you summon it; nothing is captured until you ask, a cleaner privacy story) — it has **no system-wide dictation into any field**, and it stops at *querying your work and acting through integrations* rather than **putting finished writing where your cursor is, in your voice**. It's aimed at general knowledge workers, not the client-services writing loop.
- **HeyClicky** (YC, open-source, Mac-only) is a different paradigm: screen-aware *voice control* that points at your UI and spawns autonomous agents. No meetings, no persistent memory, no dictation-to-text — it guides and automates rather than turning your talk into finished prose.

The honest read: **no competitor covers the whole loop — and the two that come closest each miss the part that *is* the product.** QuickMind's defensibility is not any one feature — it's (a) the integration depth of the loop itself, (b) accumulated personal memory that makes switching costly, and (c) a local-AI roadmap (on-device dictation and cleanup) that turns "your client conversations never leave your machine" into a privacy story the cloud-only competitors structurally can't match.

**Dictation is the hook; memory is the moat.** Dictation is what a new user tries first, and it's the exact axis Wispr owns — so it's how we get in the door: *Wispr makes you a faster typist; QuickMind does that too, then remembers who you're writing to and hands the writing back in your voice.* The everyday speed win earns the install. The accumulated memory of your clients, projects, and tone — the thing a single-feature dictation tool structurally cannot do — is what earns the retention and makes leaving costly. Positioning leads with the speed a viewer *feels* and closes with the memory they can't replace.

## 7. Business model

- **Pro — $25/month** (or $20/month billed annually): everything, with a 20 meeting-hours/month fair-use allowance (the one raw material with unbounded cost; the same metering pattern the industry uses — Otter caps minutes).
- **Trial instead of a free tier:** 14 days, full product. A free tier burns money on unconverted strangers; a trial caps exposure at ~$1–3 per trial user (enforcement — per-user quotas and cost metering — is already built and deployed).
- **Unit economics (measured):** typical user COGS $6–10/mo; light users ~$3.50; blended gross margin ≈ **70%** at $25 across a realistic usage mix; no user profile is loss-making under the meeting-hours cap.
- Later, if demand shapes it: a meetings-heavy tier, team seats, and a BYO-key power tier. Not before revenue.

## 8. Go-to-market (bootstrap, $0 ad spend)

Paid acquisition is explicitly off the table. The channel plan is founder-led and content-led, in this order:

1. **The demo is the ad — and it's built.** A landing page is live with an animated product demo: the QuickMind pill on a macOS desktop where you ask *"what did I agree on with Dana last week?"*, it recalls the commitments from memory, and — only when you tell it to — writes the follow-up straight into your email. The page leads with that macOS scene, then a speed proof (3× faster than typing), a dictation showcase (rambles in, clean prose out), a feature deep-dive (commands · meetings · memory), and the trust/control story. Next step: swap the animated mock for real 60-second screen recordings — a Slack reply dictated at speaking speed with perfect jargon; a client call becoming a sendable recap; a messy PDF read into a summary. This product demos better than it describes.
2. **Go where the ICP already is:** consulting and freelance communities (two or three, chosen deliberately), LinkedIn build-in-public, one Show HN when the wedge story is sharp. Ship clips weekly; sell nothing for the first month; answer questions.
3. **Twenty discovery conversations** with real consultants/recruiters — not to pitch, to watch them work and count the minutes they spend on conversation-to-writing. Their words become the landing page.
4. **Referral-shaped product moments** — the meeting recap email a QuickMind user sends *is itself distribution* ("what did you use to make this?").

## 9. Current status

- Product: functioning on both platforms; core loop complete; cost-engineered and instrumented (per-user, per-feature economics visible in real time).
- Marketing: a full landing page and an animated product demo are **built** — the macOS-desktop scene, the dictation showcase, and the feature deep-dive. The Week-1 validation asset exists; only a real screen-recording clip and the waitlist wiring remain.
- Team: one founder, employed full-time elsewhere. This constraint is designed around, not ignored: the plan below fits in ≤5 hours/week.
- Traction: pre-revenue, a handful of informal testers. **Willingness-to-pay is unvalidated — that is the single question the next 30 days exist to answer.**

## 10. Risks — stated plainly

1. **Distribution, not product, is the hard part.** Funded single-feature competitors outspend any solo founder. Mitigation: niche wedge + founder-led channel; never compete on reach.
2. **Platform absorption.** Apple/Microsoft keep shipping assistant features. Mitigation: workflow depth (meetings→memory→writing loop) and cross-platform consistency; absorption also grows the category.
3. **Solo founder with a day job.** Velocity and bus-factor. Mitigation: scope discipline, the validation gate below, and refusing to spend money before evidence.
4. **Meeting-audio COGS** scale with real-world hours. Mitigated: metered allowance, already enforced in code.
5. **The everything-app temptation.** The product's breadth is a liability in positioning. The wedge (this document) is the mitigation — breadth becomes the retention story, never the pitch.

## 11. The next 30 days — validation gate

Budget: **$0 and ≤5 hours/week.** Defined now, before feelings get involved.

- **Week 1 (largely done):** landing page for the wedge is built — hero macOS demo, speed proof, dictation showcase, feature deep-dive, trust/control, waitlist CTA. Remaining this week: hook up the waitlist submissions and record one 60-second screen clip of the *real* app to sit in the macOS frame in place of the animated mock.
- **Weeks 2–3:** post the clip + story in two ICP communities and LinkedIn; one build-in-public thread; book discovery calls with anyone who bites.
- **Week 4:** one Show HN / launch post with the sharpened story.

**Continue signal (any one):** 100 waitlist signups · 10 completed discovery calls with the pain confirmed in their words · 3 strangers pre-paying $10 for early access.

**Stop signal:** none of the above by day 30 → mothball with a clear conscience: the app remains the founder's daily tool, a reusable infrastructure base, and a portfolio piece — and the decision will have been made on evidence, not exhaustion.

---

*Prepared July 2026. Unit-cost figures are measured from production usage exports (OpenRouter, Deepgram), not estimates.*
