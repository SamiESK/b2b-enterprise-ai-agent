# QuickMind — Cost Breakdown & Plan Economics

*Prepared July 2026. Every figure below is either a vendor list price or **measured** from production usage exports (OpenRouter per-request log, Deepgram usage CSV). Post-optimization stack: cost-first auto-routing (Sonnet is earned, not the default), three-tier background workers with **Flash-Lite now live** for titles/summaries, content-aware QuickDot, trivial chat on Flash-Lite, gated + trimmed memory, prompt caching live, corrected per-user metering with a by-model report.*

---

## 1. Vendor rate card (what we pay)

### LLMs — via OpenRouter (single account, per-model pricing)

| Model | Used for | Input $/M tok | Output $/M tok |
|---|---|---|---|
| **Gemini Flash-Lite** *(now live)* | **Conversation titles, conversation summaries** (lite tier) + **trivial auto-routed answers** ("hi", "ok thanks") + cheap end of QuickDot | $0.10 | $0.40 |
| Gemini 2.5 Flash | **Memory extraction + matcher** (chore tier), **meeting summaries**, **everyday factual auto-routed answers** | $0.30 | $2.50 |
| Claude Haiku 4.5 | Dictation cleanup, command correction (quality tier); tier fallback; explicit user pick | $1.00 | $5.00 |
| Claude Sonnet 4.6 | Auto-routed answers **only when earned** — writing/analysis, long multi-turn threads; unknown-model fallback | $3.00 | $15.00 |
| GPT-4o | Auto-routed answers: code (in the command **or** on-screen) | $2.50 | $10.00 |
| Gemini 2.5 Pro | Auto-routed answers: deep research, long prompts / big attached context | $1.25 | $10.00 |
| Llama-4 Maverick | Explicit user pick (measured blended: $0.157/M) | $0.15 | $0.60 |
| Perplexity Sonar / web plugin | Live-data queries | — | **+$0.005 flat per web call** |
| Claude Opus 4.1 | Explicit user pick only — **never auto-selected** (zero traffic unless pinned) | $15.00 | $75.00 |

**Auto-routing cascade (cost gradient, keyword/content heuristic — no classifier LLM):**
`Flash-Lite (trivial) → Flash (everyday factual) → Sonnet (earned: writing/analysis or long thread) → GPT-4o (code) → Gemini Pro (deep research / big context) → Perplexity Sonar (live web)`.
The shift this quarter: **Sonnet stopped being the fallthrough default and became an earned choice**, and **trivial chat dropped from Haiku to Flash-Lite** (~10× cheaper). QuickDot is now `auto` too, so each transform earns its model instead of every transform paying Haiku.

Anthropic prompt caching (now working): cached input reads at ~10% of list price on Anthropic-routed calls — effectively discounts the ~2.5k-token system prompt on every Claude answer and every dictation cleanup. (Applies to a smaller share of traffic now that fewer answers route to Claude.)

### Speech — Deepgram (one account, $200 signup credit active, ~$198 remaining)

| Service | Rate | Note |
|---|---|---|
| Nova-3 monolingual streaming (meetings, live dictation) | **$0.0048/min — CONFIRMED** (deepgram.com/pricing, July 2026) | Open item: whether diarization adds a per-minute surcharge on this plan — check one meeting's line item in the billing console |
| Nova-3 monolingual pre-recorded (batch dictation/commands) | ~$0.0043/min | ~$0.0014 per 20-second dictation |
| Aura TTS (AI voice) | $0.030 / 1k characters | ~$0.009 per read-aloud answer |

### Everything else

| Item | Rate | Monthly reality |
|---|---|---|
| Voyage embeddings (memory) | $0.12/M tok | ~$0.03–0.05/user — rounding error |
| Infra (AWS ECS Fargate + ALB, RDS Postgres `db.t4g.medium` Multi-AZ, Sentry) | fixed | **⚠️ needs re-measuring** — the old ~$20–50/mo predates AWS; AWS has not yet run a full month. Re-derive from the first complete invoice. No Redis line: the rate limiter runs in-process. |
| Stripe | 2.9% + $0.30 | $0.88 on a $20 charge; $1.46 on $40 |

---

## 2. Unit economics (cost per user action, measured)

| Action | What fires | Cost |
|---|---|---|
| AI question, all-in | routed answer + trimmed memory-injection tax + Flash-Lite chore tail | **~$0.009** (trivial ~$0.0005 on Flash-Lite; factual ~$0.003 on Flash; earned Sonnet-class ~$0.02) |
| Dictation (~20s / ~50 words) | batch STT + Haiku cleanup | **~$0.0025** |
| QuickDot transform | now `auto` — most fire Flash-Lite/Flash | **~$0.0005–0.001** typical (a "rewrite" earns Sonnet → higher, but that's the case where quality is read) |
| Recorded meeting, 45 min | streaming STT $0.22 + Flash summary $0.006 + Keep extraction $0.005 | **~$0.23** |
| AI voice read-aloud | Aura TTS | ~$0.009 |
| Background tail per exchange | title + summary now on Flash-Lite; extraction on Flash **and skipped entirely on trivial exchanges** | ~$0.0008 |

**The structural fact:** everything except meetings costs *tenths of a cent*, and the tail is now thinner — titles/summaries moved to Flash-Lite, memory extraction is skipped on greetings/acks, and each answer injects ~10 memories instead of 20. Meeting audio is still the only input where a user consumes unbounded real-world time at a hard per-minute price — it is the number that plan design must cap, on every tier.

---

## 3. The plan lineup

### Free Trial — 7 days, no card
Hard lifetime allowances (not per-day): **10 AI commands · 100 dictation words · 2 meetings @ 15 min**. No memory, no titles/summaries (chores disabled — also the Pro differentiator).

| Cost line | Route | Cash cost |
|---|---|---|
| 10 commands | OpenRouter `:free` models (shared 1,000/day pool; env flips to paid Flash = $0.02/user if pool saturates) | **$0** |
| 100 dictation words | Deepgram credit | $0 cash (~$0.003 credit) |
| 2 × 15-min meetings | Deepgram credit | $0 cash (~$0.14 credit → credit funds ~1,400 trial users) |
| **Total per trial user** | | **$0 cash · ≤$0.15 credit/list** |

### Pro — $20/month
Positioning: everything, for a working professional.

- Unlimited-feeling commands, dictation, QuickDot (invisible abuse ceiling: **$2/day cost cap** — `PRO_DAILY_COST_USD`, enforced per plan in `usageMeter.checkQuota` since 2026-09-09; before that a single `QUOTA_DAILY_COST_USD` of $10 applied to every plan, i.e. a $300/mo worst case on a $20 plan). Plus a **$12/period cost ceiling** (`PRO_MONTHLY_COST_USD`, resets on the subscriber's own billing-period start — `planGate.currentPeriodStart` — like the credit pool, added 2026-09-11; was calendar-month before that, which gave anyone who signed up after the 1st a bonus early reset before their first real renewal) — sized to clear a typical month ($6.45) plus the whole credit pool ($5), so it stops only the bulk-transcription profile and guarantees ≥ $7 kept per Pro account
- **20 meeting-hours/month** (≈ 5 h/week recorded — above the average 9-to-5er)
- Full memory, all premium models, custom vocabulary, TTS

### Max — $40/month
Positioning: for people who live in meetings, and power users.

- **45 meeting-hours/month** (≈ 2+ hours recorded every workday)
- Higher daily ceilings (2× command/dictation caps, **$4/day cost ceiling** — `MAX_DAILY_COST_USD`; **$22/month** — `MAX_MONTHLY_COST_USD`, typical $11 + the $10 pool, guarantees ≥ $16.50 kept per Max account)
- **4,000 premium credits/month** (2026-09-09, was 6,000): 2× the price, 2× the pool. Anyone who needs more buys a pack.
- Priority model routing (e.g., Sonnet/GPT-4o preferred where auto mode would pick mid-tier; optional Opus access for explicit picks)

---

## 4. Margin math per plan

Net revenue after Stripe (2.9% + $0.30): **Pro $19.12 · Max $38.54** (prices $20 / $40 since 2026-09-09).

### Worst case: every user burns the whole premium pool

The premium pool is the only capped cost line (1 credit = $0.0025; `planGate.allowPremium` clamps to base models once it is spent). Everything else — base-model answers, dictation STT + cleanup, meeting STT + summaries — scales with talk time, at ≈ $0.30 per recorded meeting hour.

| Plan | Pool | Pool cost | Net after Stripe | Pool as % of net |
|---|---|---|---|---|
| Pro $20 | 2,000 cr | $5.00 | $19.12 | 26% |
| Max $40 | 4,000 cr | $10.00 | $38.54 | 26% |

Pro, pool fully burned, plus the usage profiles below:

| Profile | Meetings | Non-pool COGS | Total COGS | Margin | % |
|---|---|---|---|---|---|
| Light | 1/wk | $2.25 | $7.25 | $11.87 | 62% |
| Typical | 3/wk | $6.45 | $11.45 | $7.67 | 40% |
| Heavy | 20 h/mo | $12.90 | $17.90 | $1.22 | 6% |

Max, pool fully burned:

| Profile | Meetings | Non-pool COGS | Total COGS | Margin | % |
|---|---|---|---|---|---|
| Typical Max | 25 h/mo | $11.00 | $21.00 | $17.54 | 46% |
| At 45 h | 45 h/mo | $18.00 | $28.00 | $10.54 | 27% |

Max was 6,000 credits (3× the pool for 2× the price → 33% / 14% on these rows); cut to 4,000 on 2026-09-09 so the step is 2× price, 2× pool. Nobody was on Max yet, so no one to grandfather; a Max buyer who needs more has the packs. Blended, with full burn assumed for everyone (half light / 40% typical / 10% heavy Pro): ≈ $9 kept per Pro user (~46%).

### Credit packs (top-ups) — 2026-09-09

One-off Stripe purchases (`POST /api/billing/topup`, Checkout `mode: 'payment'`), paid plans only. Bought credits **never expire** and are spent only **after** the month's included pool, so they never replace what the plan grants. Amounts live in `config.js TOPUP_PACKS`; each pack needs a **one-time** Stripe Price in `STRIPE_PRICE_TOPUP_SMALL / _MEDIUM / _LARGE`. Lower margin than the subscription because it is raw model usage, but every dollar of it is revenue otherwise lost when the pool runs dry:

| Pack | Credits | Our cost | Kept after Stripe | Margin |
|---|---|---|---|---|
| $10 | 1,500 | $3.75 | $5.66 | 57% |
| $25 | 4,000 | $10.00 | $13.97 | 56% |
| $50 | 9,000 | $22.50 | $25.75 | 51% |

Mechanics: the webhook records a paid session into `credit_topups` (UNIQUE on the Stripe session id, amounts copied from config, never from metadata). The balance is **derived** — purchases minus each past month's premium overflow beyond the pool (`planGate.premiumAllowance`) — so there is no ledger of deductions to drift. `allowPremium` compares this month's premium use against pool + carried-in top-ups; the **monthly cost ceiling rises by the cost of those credits** so a paying top-up buyer is never stopped by the abuse guard. The desktop shows the balance and packs on Profile → Subscription and nudges once per session when a paid plan's answer is clamped to a base model. Mobile has no billing screen today, so nothing to add there.

**Guaranteed floors (2026-09-09; reset boundary moved from calendar month to each subscriber's billing period on 2026-09-11).** The monthly cost ceilings turn the averages into floors: no Pro account can cost more than $12 in a billing period, no Max account more than $22 → every Pro account keeps ≥ $7.12 (37%), every Max account ≥ $16.54 (43%). The ceilings were sized to clear a *typical* month plus the whole credit pool, because the card promises those credits — a tighter number (the $7 / $16 first proposed) would have cut ordinary paying users off in the last week. Tighten via env once a month of real per-user burn (admin usage report) says where typical actually sits. The tables below are the measured-usage view (no full-burn assumption) and were computed at the earlier $25 / $35 prices — the COGS columns still hold, the margin columns are ~$5 high for Pro and ~$5 low for Max.

### Pro ($20) — monthly COGS by usage profile

| Profile | Questions/day | Dictations/day | Meetings | AI+STT COGS | +Infra | Margin | Margin % |
|---|---|---|---|---|---|---|---|
| Light (~half of users) | 4 | 10 | 1/wk | $2.75 | $3.25 | **$20.72** | 86% |
| Typical | 10 | 30 | 3/wk (45 min) | $7.53 | $8.03 | **$15.94** | 66% |
| Heavy (at 20 h meeting cap) | 20 | 60 | 20 h/mo | $14.98 | $15.48 | **$8.49** | 35% |

### Max ($35) — monthly COGS by usage profile

| Profile | Meetings | Other AI | COGS | Margin | Margin % |
|---|---|---|---|---|---|
| Typical Max buyer (~25 h) | 25 h ≈ $7.50 | $5.50 | $13.50 | **$20.18** | 60% |
| At the 45 h cap | 45 h ≈ $13.50 | $7.00 | $21.00 | **$12.68** | 38% |

### Blended (assumed mix: 70% light/typical Pro, 25% typical, 5% Max-heavy)

**≈ $5–7 average COGS per paying user → ~73% blended gross margin.** No profile is loss-making; the caps make that structural, not hopeful.

### Deepgram rate — resolved
Nova-3 monolingual streaming confirmed at **$0.0048/min** (July 2026) and encoded in the metering config (`PRICE_DEEPGRAM_STREAM_PER_MIN` / `PRICE_DEEPGRAM_BATCH_PER_MIN`). One open sub-item: confirm diarization carries no per-minute surcharge on this plan by checking a single meeting's line item in the billing console — if it adds ~$0.002/min, meeting COGS rises ~40% and the heavy-profile margins tighten accordingly.

---

## 5. Levers — pulled this quarter, and still on the table

### Pulled ✅ (live in code, pending redeploy)

| Lever | What shipped | Saves |
|---|---|---|
| Cost-first routing | Sonnet is earned, not the fallthrough default; everyday Q&A → Flash | biggest single win — stops paying Sonnet for ordinary questions |
| Trivial chat → Flash-Lite | greetings/acks dropped from Haiku to Flash-Lite | ~10× on the cheapest, highest-volume messages |
| Flash-Lite for titles + conversation summaries | new `lite` tier in `llmClient` | ~$0.03/user-day |
| Content-aware QuickDot | pinned Haiku → `auto` cascade | cheaper on fixes, better on rewrites |
| Memory-extraction gate | skip the extraction LLM on trivial exchanges (no fact to pull) | removes a full chore call on a large share of turns |
| Memory-injection trim | retrieval 20 → 10 items | ~20–30% off every answer's input tokens |
| By-model reporting | `/api/admin/usage/by-model` verifies the routed mix | observability — confirms Flash/Haiku/Lite dominate |
| Hybrid retrieval (RRF) | vector + keyword fused every query (was keyword-fallback-only) | precision on exact-term queries (names, codes, IDs) |
| Retrieval-quality logging | per-query `highConf/both/vecOnly/kwOnly/bestDist` + answer-utilization proxy | data to tune retrieval thresholds instead of guessing |

### Still on the table (not yet pulled)

| Lever | Saves | Risk |
|---|---|---|
| Context audit / trim on simple queries | ~10–20% off answer input | low |
| RAG reranker (Voyage rerank) | precision on large candidate sets | **deferred** — adds a paid call + latency to every command; earn it with the new utilization metrics first. Overkill at per-user scale (retrieving ~10 from hundreds). |
| RAG physical partitioning | faster search at scale | **deferred** — per-user `WHERE` + HNSW is fine until millions of memory rows; premature now. |
| Dictation cleanup → Flash (guarded A/B) | ~$0.5/mo heavy user | medium — quality-visible, test first |
| Short-circuit greetings (canned reply, zero LLM) | Flash-Lite → $0 on "hi"/"thanks" | low, but replies feel scripted |
| Local Whisper (free tier + Mac) | STT → $0 structurally | engineering (quarter-scale) |
| Model prices | fall every quarter | automatic; price stays $20/$40 |

---

## 6. What must be true for these numbers

1. **Meeting-hour caps enforced** — the only non-negotiable. Metering (`stt_seconds` per user) already exists; the cap check is a small addition.
2. **Deepgram rates confirmed and encoded** ✅ ($0.0048 streaming / $0.0043 batch); meeting minutes now metered into per-user usage at summarize time. Remaining: confirm diarization surcharge (see above).
3. **Trial abuse guarded** — lifetime caps keyed to account; the daily quota system already prevents runaway loops.
4. **Chores stay on the cheap tiers** — `BACKGROUND_CHORE_MODEL` (Flash) and `BACKGROUND_LITE_MODEL` (Flash-Lite) protect the background stack from regressing; titles/summaries must not drift back up to a Claude tier.
5. **Auto stays cost-first** — the router's fallthrough must remain Flash/Flash-Lite, with Sonnet gated behind a positive writing/analysis or long-thread signal. The `/api/admin/usage/by-model` report is the check: if Sonnet/Opus/GPT-4o rise above a small earned slice of calls, routing has regressed.
