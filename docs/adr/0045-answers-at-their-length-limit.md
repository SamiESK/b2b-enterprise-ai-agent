# ADR 0045: Answers at their length limit, and long dictations

Date: 2026-11-09 · Status: accepted

## Context

Asked "what are the character limits for streaming?", the answer turned up two
places where text was cut with no word to anyone:

1. **An answer at its limit.** One answer is at most `TOKENS.sonnetStream`,
   8,192 tokens, about 25,000 to 30,000 characters of English. An answer that
   got there stopped, mid-sentence if that is where it was. Nothing read the
   provider's "stopped for length" signal: no error, no notice, no way to get
   the rest.
2. **A long dictation's cleanup.** The cleanup model writes the dictation back
   about as long as it was said, and its answer was capped at 2,048 tokens,
   about 1,100 to 1,200 words on Haiku 5.5's tokenizer. A longer take ran out
   of room, and the word check (`dictationSafety.js`), which counts a word as
   kept if it appears anywhere in the answer, let the cut text through: an
   answer cut after 40% of a 1,500-word dictation passed as "80% kept". And a
   cleanup slower than the desktop's waits (10 s of silence on the request,
   30 s in all) ended in "Transcription failed" with every word lost.

The owner chose, for the answers: "say when one was cut, with a way to continue
it"; for dictation: "give the cleanup more room, and paste the uncleaned
transcript when it still runs out". Then: "fix both".

## Decision

### Dictation

- **Room in proportion** (`server/dictationRoom.js`): 2.5 tokens a word plus
  512, never under the 2,048 floor, at most `TOKENS.dictationCleanupMax`
  (8,192), about 4,600 words. Short dictations keep the cap they had.
- **Cut, it is not pasted.** The completion says how it ended (`onFinish`,
  through llmClient, the gateway and every provider; OpenRouter's "length" or
  the provider's own word for it, `openrouterClient.ranOutOfRoom`). At its
  limit, the uncleaned transcript goes instead (path `cut` in
  `dictation_pairs`), as a safety rejection always did.
- **On time.** The client says how long it waits (`cleanupWaitMs`, desktop
  builds from this change: 30 s up to 600 words, then 25 ms a word, at most 3
  minutes, `desktop/lib/dictationWait.js`); an installed app that says nothing
  waits 30 s. The cleanup answers before that runs out, with the uncleaned
  transcript if it must (path `deadline`), and the route keeps the connection
  alive with spaces before the JSON (`server/slowJson.js`; JSON allows them)
  so no client gives up on a quiet socket.
- **Never dropped.** On the desktop, a cleanup that fails or does not come back
  is pasted tidied locally (`local-cleanup` with `force`), and as heard if even
  that fails (`floating-btn.js _cleanRawDictation`).

### Answers

- **The stream says it.** A caller that asks (`reportCut`; only the command
  route does) hears `{ __cut: true }` after an answer that reached its limit,
  from OpenRouter and from a person's own Anthropic or OpenAI key alike;
  `actionEngine` turns it into a `cut` event. Every other reader of the stream
  takes an object it does not know as text, so none is sent to them.
- **On the done event.** The route marks the answer's `done` with `cut: true`
  and `continuable`. Where it stopped (`answerContinue.cutWhere`): in text (a
  list, a table, code, a draft), it can go on; in a [FILE] block, it is finished
  in rounds already (ADR 0044) and not marked; in an action block or
  ACTION_JSON line, going on would write the action out without doing it, so it
  is marked but not continuable.
- **Continue is a /command request** with `continueAnswer: true`:
  - Its request text is `CONTINUE_INSTRUCTION`, the server's own, never the
    client's words, so no word list in the route reads a click as a request
    for something else; held by a test against every list the scorecard
    mirrors. The decisions that matter are guarded on it besides: no web, no
    lookups, no document-edit mode, no forced note or file, no Assistant, no
    memory recall, no photos.
  - The answer being continued comes from the client's thread (the desktop) or
    the saved conversation (the phone, which sends none). It goes back to the
    model with its end (`forModel`: whole up to 30,000 characters, else its
    first 6,000 and last 24,000), since history otherwise keeps a message's
    first 10,000 and the model could not see where it stopped. (Superseded the
    same day: every earlier message goes back whole, and `forModel` is gone; see
    the addendum on follow-ups below.)
  - It is routed as the request it continues, not as the instruction.
  - The model repeats the answer's last few words and goes on; the route takes
    the repeat out of the stream (`createJoiner`, matching whitespace loosely,
    a plain space or line break when there is no repeat), so the halves meet
    mid-word if need be.
  - The rest joins the same answer in the saved conversation
    (`db/messages.js appendToLastAnswer`): only the owner's conversation, only
    when its last answer ends the way the client's copy does. No "go on"
    message is stored, and no title, summary or memory work runs.
  - Anything the rest makes (a note, a reminder, an email to confirm) runs as it
    does for any answer.
- **The apps.** One card for the strip and the main window
  (`desktop/src/shared/cut-notice.js`), the same words on the phone
  (`ChatScreen.js`). Continue streams the rest into the same bubble (the
  strip's `resumeStreamingBubble`, the main window's `_ovContinue`), so a list
  or code block across the cut renders as one and Copy copies all of it; the
  first half's cards stay where they are and only the rest draws new ones. Only
  the latest answer keeps a Continue. A failed continuation puts the answer back
  as it was and its card says why, with Continue.
- **Paste.** A cut answer is not pasted: half an email in someone's draft is
  worse than none. Its card says it pastes once it is finished, and the strip
  pastes the whole answer when a continuation completes it.

## Consequences

- Nothing is cut without a word: an answer says it stopped, and a dictation's
  words all arrive, polished or not.
- A long dictation waits longer for its polish (up to 3 minutes for a very long
  one); past what the client waits, it is pasted uncleaned.
- A continuation is one more AI request (it counts toward the plan's daily
  requests, and plan and quota gates apply as to any command).
- The network-drop resume in the strip (`ipc/strip.js`, "Mid-stream network
  drop") still sends its own instruction as an ordinary follow-up; moving it to
  `continueAnswer` would give it the answer's end too. Not done here.
- Not measured against a live model from a cloud session (no key reaches
  OpenRouter from it): whether models repeat the last words as asked is what
  the joiner's fallback is for. `[cut] the answer reached its length limit`,
  `[continue] going on from a N-character answer` and `[continue] joined the
  saved answer` in the server log, and `[cleanup] the answer reached its limit`
  or `no answer within Nms` for dictation, are the measurement.
- Needs a deploy (server) and a desktop build (the card, Continue, the
  dictation wait and fallback). Installed desktop apps get the dictation half
  on deploy: more room, the uncleaned text instead of a cut one, and an answer
  inside their 30 s.

## Addendum (2026-11-09): the strip's stall timer hears the keep-alive

A third way an answer ended without its end: the strip gave up on it. Its stall
timer (`src/strip/ipc-handlers.js`, 45 s) reset on text, a status line or a
step, and the server's keep-alive never reached it: `routes/ai.js` writes an SSE
comment (`:hb`) every 15 s while it works, and the desktop's stream reader
(`server/apiClient.js` `streamAICommand`) read only `data:` lines. So work with
nothing to show read as silence: each part of a file finished in rounds
(fileInPieces.js, written whole by Claude Haiku, up to 8,192 tokens, with one
status line at its start), a model thinking a long while before its first word,
a large request being read in, a slow data-source lookup. Past 45 s the strip
cancelled an answer that was still coming and put "The model provider timed
out. Try again." in place of everything already written.

- `streamAICommand(payload, endpoint, { onAlive })` calls `onAlive` for each SSE
  comment, and yields nothing for it: no reader of the stream sees a new event,
  and a stream that dies having sent only keep-alives fails as one that never
  started (not "interrupted", which would start the resume).
- Every stream the strip shows passes it on while it is the live one: the
  command, its network-drop resume and Continue (`ipc/strip.js`), and a voice
  command's answer (`ipc/pill.js`), as `strip-stream-alive`; the preload's
  `onStreamAlive`; the page kicks the timer with it only while an answer
  streams. 45 s now means three keep-alives missed: the server or the
  connection is gone.
- A real timeout keeps what was written. An answer with text is finalized as
  written, not pasted, with the cut card's `stopped` variant under it ("Stopped
  before the end", no Continue: the answer never reached the thread the server
  would go on from); one with no text says "QuickMind stopped responding. Try
  again." The main window and the phone have no such timer.

`server/__tests__/stream-keepalive.test.js` runs the real reader against a
stand-in API (2 of 5 red on the old reader); `desktop/scripts/strip-stall-probe.js`
runs the real strip page on Playwright's clock: three minutes of only
keep-alives after text, two before the first word, real silence with and
without text, a late keep-alive (6 of 8 red on the old page: "The model provider
timed out" over the written text); `strip-keepalive.test.js` holds the wiring.
Desktop only: the server already sends the keep-alive. Needs a desktop build
(and company builds).

## Addendum (2026-11-09): an answer has its model's own room

"Can't we just remove those limits? and keep it like that?", then "it's not
just open router, even when adding API keys like the enterprise server". Every
streamed answer asked for 8,192 tokens (`TOKENS.sonnetStream`), on QuickMind's
key and on every key a person or a company adds. Now each asks for its model's
own maximum (`server/answerRoom.js` `roomFor`), on every path:
`openrouterClient` (QuickMind's key, a person's or a company's OpenRouter key),
`llmProviders/anthropic.js` and `llmProviders/openai.js` (a person's or a
company's Anthropic or OpenAI key). The maximums are the providers' own: Claude
128K on the 4.6 line and later and 64K on Haiku 4.5 (Anthropic's catalog);
GPT-6.1 Terra and GPT-6 Luna 128,000, GPT-4o 16,384, Gemini 2.5 65,535,
Gemini 3 65,536, Sonar 128,000, gpt-oss-120b 32,768 on the fast providers it
is pinned to (LiteLLM's catalog, read the same day). A model not listed asks
for 32,768. There is no limit of ours below a model's own; past it the answer
is cut and marked as this ADR says, with Continue. `ANSWER_MAX_TOKENS`, unset,
is an operator's brake for a day when spend runs away.

Room is asked for before a word is written, and some providers weigh it then.
`roomAfterRefusal` reads such a refusal and the request is asked once more,
before anything else reads the refusal (so a room problem is never taken for a
key's or a length's):

- OpenRouter, a key's credit covers less ("can only afford N", 402): N, or the
  old 8,192 if N is less, which is refused as before (`byok_no_credit`).
- The model's maximum, as the provider says it (Anthropic's "max_tokens: X >
  Y, which is the maximum allowed", OpenAI's "supports at most Y completion
  tokens"): Y.
- The request and its room together pass the model's window (Anthropic's
  "input length and `max_tokens` exceed context limit: X + Y > Z", OpenRouter's
  and OpenAI's "maximum context length is Z … (X of text input …)"): what is
  left, if that is at least 8,192. Less, and the old room would have failed the
  same way, so it goes on to the long-request handling as before
  (`promptTooLong.js`).
- Anthropic and OpenAI only, a 429 at the start: their rate limits can count
  the whole maximum against a small account's per-minute budget; once more at
  8,192. OpenRouter's own 429s are not about room.

No request is tried more times than before: on Anthropic the first ask goes
without the SDK's retries and the second gets the rest of them; on OpenAI the
smaller ask is the ladder's next try. Nothing is retried once a word is out.

The 15-minute ceiling on a stream (10 × the 90 s stall timer, in all three
clients) is gone: an answer as long as its model writes can stream longer. The
90 s check for a stream that sends nothing stays: it ends a dead connection, not
a long answer. The strip's own timer hears the server's keep-alive (the
addendum above), and nothing between the server and the clients cuts a long
response (the load balancer's idle timeout is 180 s, the keep-alive is 15 s).

What stays at 8,192: non-streamed completions that name no room (background
work), each round of a file finished in pieces (`fileInPieces.js`, rarely
needed now), QuickDot's 12,000-character pieces (each well inside the room),
and the dictation cleanup's ceiling (`dictationRoom.js`).

`server/__tests__/answer-room.test.js` runs the real gateway, the OpenRouter
client and both adapters (Anthropic's through its SDK) against a stand-in
network: each path's ask, every refusal kind, a company's keys, a persistent
rate limit tried no more than before, and the ceiling gone; 11 of its 19 checks
are red on the old clients (the other 8 test the rule alone). NOT yet run against
the live providers: `refused N tokens of room (…): asking for M` in the server
log is the line, and OpenRouter's Activity page shows each request's
`max_tokens`. Server only: a deploy reaches installed apps.

## Addendum (2026-11-09): a follow-up gets the conversation whole

"Fix the follow up next" (the screen's own 200,000 characters left as they
are: "idk about the screen context"). An earlier message went back to the model
cut, and nothing said so:

- every message a client sends with a follow-up (the desktop's strip and main
  window), to its first 10,000 characters (`sanitizeHistory`,
  `TOKENS.historyMaxMsgChars`), and the text of a message with pictures to
  10,000 in all;
- on the phone, which sends no thread and whose follow-ups read the saved chat
  as a CURRENT SESSION block (`memory.formatSessionContext`), to 1,200
  characters each, from the chat's FIRST 200 messages
  (`getConversationMessages` read in position order), so past 200 messages the
  "recent exchanges" were the oldest, and a Continue from the saved thread
  found the wrong answer.

After an answer listing 183 facilities, "now sort that list by cluster" reached
the model with the first dozen of them, and a partial list could come back as if
it were whole.

Now:

- `server/conversationHistory.js` (moved out of `routes/ai.js`) keeps each
  message whole: only user and assistant, the last 100, pictures validated as
  before. `historyMaxMsgChars` is gone, and with it `answerContinue.forModel`:
  the answer being continued goes whole like every other message.
- `server/historyFit.js` `fitHistory` sizes a follow-up to the window of the
  model that answers it (`answerRoom.windowFor`: Claude 4.6 and later 1M,
  Haiku 4.5 200K, GPT-6.x 922K, GPT-4o 128K, Gemini 1M, gpt-oss 131K, Sonar
  128K, unlisted 128K), just before it goes out, in
  `llmGateway.llmStreamWithHistory`: every key, QuickMind's, a person's, a
  company's. Every message whole while the request fits, at 2.5 characters a
  token (data's figure, so a fit never overfills); past it the OLDEST go first,
  with a note in their place; the newest whole whenever it fits at all, else
  its start and its END with a note (where a follow-up or a Continue picks up).
  On a person's or a company's key a request past the window would be refused
  with no model to switch to (ADR 0022), which is why it is fitted rather than
  sent and hoped for.
- The phone's block carries each message whole, sized by `fitSession` to the
  smallest window QuickMind routes to (about 250,000 characters: built before
  the model is chosen), the oldest left out first with the same note; and it
  and Continue read the chat's LATEST messages (`getConversationMessages(…,
  { latest: true })`).

`history-whole.test.js` (the module, the fitting, the phone's block, the
route's wiring, and the real gateway on QuickMind's key and a company's
Anthropic key against a stand-in network) and `conversation-latest-db.test.js`
(a 260-message chat on a real Postgres); 5 of the first's 14 checks and 1 of the
second's 3 are red on the old route, block, gateway and query (the others test
the new modules alone). Server only: a deploy reaches installed apps, the phone
included. NOT yet run live: `[history] fitted to …` in the server log says when
a conversation was longer than its model reads.
