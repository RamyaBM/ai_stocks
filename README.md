# AI Boop — what's happening in AI, right now

AI Boop is a Chrome extension that puts a small floating card in the corner of every website.
The card shows what is happening in the AI world **as it happens**: official launches, trending
discussions, open-source hits, outages, and breaking news. It updates by itself every few minutes.
Its mascot, **Boop**, shows the mood at a glance, and **Catch me up** tells you the five biggest stories in about 30 seconds.

![AI Boop, For you](docs/screenshot.png) ![Catch me up](docs/catch-me-up.png)

## Assignment 3 at a glance: the agentic Chrome plugin

| Requirement | Where |
|---|---|
| Handles what an LLM can't do alone | Live prices, dated news, exact math, and ongoing price monitoring, all through tools |
| 1. LLM called in a loop, each call carrying the whole history | [`src/agent/loop.js`](src/agent/loop.js): query → LLM → tool calls → tool results → LLM → … → final answer. The logs show "sent 1, 3, 5, 7 messages of history". |
| 2. Reasoning chain shown | Toolbar popup → **📈 Stocks** → **Ask the agent**: every LLM call, tool call (with input) and tool result, then the final answer |
| 3. At least 3 custom tools | 8 tools in [`src/agent/tools.js`](src/agent/tools.js): `find_ticker`, `get_stock_price`, `get_price_history`, `analyze_trend`, `get_smart_levels`, `search_stock_news`, `calculate`, `watch_price` |
| 4. Clear names, described schemas, helpful errors | Each tool has a JSON schema with every field described; inputs are checked, and errors say how to fix the call (e.g. *"No price data for "NVIDIA"… Call find_ticker with the company name"*) |
| LLM logs | [`logs/`](logs/): one file per run, with the query, each LLM response, each tool call and result, and the final answer. Logs 07–08 show error handling. |
| Tools used per example | [table below](#examples-and-the-tools-the-agent-used) |

Model: Claude Haiku (`claude-haiku-5-5`) with native tool use, called directly from the extension with your own API key.

## Features

| | |
|---|---|
| **Boop, a mascot with moods** | 😴 sleepy = all quiet · 🙂 curious = news for you · 😄 excited = a launch · 😟 worried = an AI service is down. On the bubble, the card and the toolbar icon. |
| **Catch me up** | The five biggest stories, one at a time. `←` `→` to move, **Listen** to have them read aloud by your computer's own voice, **Save** for later. Afterwards only newer stories are offered. |
| **For you** | Tap the companies and topics you care about. Every story says why it's there ("Because you follow Anthropic"). The unread count follows your interests too. |
| **Saved** | Keep up to 100 stories, for as long as you like. |
| **Floating live card** | Bottom-right on every site. Drag it anywhere; it remembers where you put it. |
| **Minimize to a bubble** | Click `–`, press `Esc`, or press `Alt+Shift+B`. The bubble shows a count of new updates and does a little *boop* bounce when something arrives. |
| **Everything: 8 categories, 30 sources** | 🚀 Launches (Anthropic, OpenAI, Google AI, DeepMind, Hugging Face, NVIDIA) · 📰 Breaking (Google News, TechCrunch, The Verge) · 🛠️ Dev & infra (vLLM blog + releases, LangChain, PyTorch, Anthropic Engineering, Product Hunt AI) · 📄 Papers (Hugging Face Daily Papers, arXiv cs.AI / cs.DC / q-fin, AI papers only) · 🔥 Trending (Hacker News) · ⭐ Open source (Hugging Face trending models & Spaces, GitHub) · ✍️ Curators (Simon Willison, Ahead of AI by Sebastian Raschka, TLDR AI) · 🔴 Outages (ChatGPT/OpenAI, Claude, Perplexity, GitHub Copilot status pages) |
| **Fresh: every 5 minutes or less** | Outage pages every 2 min, breaking news and Hacker News every 3, everything else every 5. Most checks are a tiny "nothing changed" (304) reply. |
| **No stale "NEW"** | Only things published in the last 12 hours can be NEW, raise the badge or notify. Old posts found late, and old models that are trending again, are never presented as new. |
| **One story, one row** | The same launch reported by 7 outlets shows once, as the official post, with "+6 sources". Quantized re-uploads of a trending model count toward the original. |
| **Verified only** | **✓ OFFICIAL** marks posts from the company or project itself. Google News outlets outside a trusted-newsroom list can only *corroborate* a story, never start one. Rumors, leaks, "sources say" and question headlines are hidden (Settings → *Show unconfirmed reports*). |
| **Outage alerts** | Boop looks worried, and the outage leads the list with a LIVE tag, while ChatGPT or Claude is having problems; "Resolved ✓" when it's over. |
| **✦ Daily Brief** | Everything from the last 24 hours, today or yesterday, grouped by category, with a written summary. |
| **AI summary, 3 ways** | 1) Chrome's built-in on-device AI (free, private) → 2) Claude, with your own API key → 3) a quick ranked summary that always works. |
| **Streamed, schema-checked Claude brief** | With a Claude key, the brief comes from **Claude Haiku** and appears word by word as it streams in. Claude must answer in JSON that follows a schema (`src/brief/schema.js`); every reply is validated, and a reply that fails is retried once with the exact validation errors. The footer shows "✓ valid JSON" and the time taken, and **View JSON** shows the raw output. |
| **Learns from you** | `✕` on any item = "not interested" (with Undo). Hide 3 from the same source and AI Boop offers to mute it. |
| **Notifications** | Only for big moments: official launches and outages. Never for the backlog on first install. |
| **Respectful** | Hide the card per site (e.g. video calls), it hides itself in full-screen video, and it supports dark mode, keyboard use, screen readers, and reduced motion. |

## 📈 Stock Tracker

Open it from the toolbar popup (**📈 Stocks**) or the **📈** button at the bottom of the floating card. Pick the companies you follow (search by name or ticker; 8 big tech names to start), and for each one see:
- the live price (delayed) and today's change, refreshed every minute;
- a 6-month or 1-year chart with a hover tooltip;
- the **highest and lowest close**, with dates, and how far today is from each;
- **the journey**: every turning point where it peaked and started falling, or bottomed out and started rising, as plain sentences ("Fell 21% from $252 (Apr 27) to a low of $199 (Jul 20)"). Choose how big a move counts as a turn: 15%, 8% or 4%.

It shows how a stock has moved, not what to buy: past moves don't predict future ones.

## 🔔 Always-on smart alerts (no laptop needed)

A free scheduled job on GitHub (`server/monitor.mjs`, `.github/workflows/stock-watch.yml`) checks your watchlist every 10 minutes during US market hours. Instead of one fixed price, it learns **smart levels** from each company's own last 2 years (`src/agent/signals.js`):

| Alert | When it fires |
|---|---|
| Usual pullback reached | it has fallen from its recent high by at least its usual pullback (median of its past falls) |
| Usual rally reached | it has risen from its recent low by at least its usual rally |
| Near / new 52-week low or high | within 2% of, or past, its 52-week extremes |
| Unusually big day | today's move is over 2.5× its usual daily move (and at least 2%) |
| Your own level | optional fixed prices in `server/watchlist.json` |

Each alert goes to **Telegram and/or email**, once (it re-arms when the price moves back), with a short **AI summary of recent news** from the agent (Claude Haiku + `search_stock_news`). The Tracker shows the same levels for every company. Setup: [`server/SETUP.md`](server/SETUP.md).

**Testing without market moves:** `node server/monitor.mjs --simulate=drop` (or the **simulate-drop** mode on the Actions tab) uses real history but a pretend price and sends a real alert marked 🧪 SIMULATED; in Chrome, the **🧪 Test** button on a price watch shows its real notification with a pretend price.

## 📈 Stock Agent (agentic AI)

Open it from the toolbar popup (**📈 Stocks**). You ask a question; Claude Haiku answers it in a loop, calling tools for anything it can't know or compute reliably: live prices, dated news, exact math, and ongoing monitoring. The page shows the whole reasoning chain: every LLM call, every tool call with its input, and every tool result, then the final answer.

**The loop** (`src/agent/loop.js`): query → LLM response with tool calls → tool results → LLM response → … → final answer. Every LLM call sends the full history so far (1, 3, 5, 7 … messages), using Claude's native tool use. It stops after 8 LLM calls and then asks for a final answer without tools.

**The tools** (`src/agent/tools.js`), each with a name, a described JSON schema, input checks, and an error message that tells the model how to fix its call:

| Tool | What it does | Data source |
|---|---|---|
| `find_ticker` | Company name → ticker symbol (so the model doesn't guess) | Yahoo Finance search |
| `get_stock_price` | Latest price, previous close, today's change % | Yahoo Finance chart (no key) |
| `get_price_history` | Daily closes and % moves over N days, biggest up/down day | Yahoo Finance chart |
| `analyze_trend` | 6-month or 1-year journey: high, low, turning points, up/down legs | Yahoo Finance chart + `src/agent/trend.js` |
| `get_smart_levels` | Usual pullback/rally learned from 2 years, alert levels, which signals are active now | Yahoo Finance chart + `src/agent/signals.js` |
| `search_stock_news` | Dated news headlines with sources for the last N days | Google News RSS |
| `calculate` | Exact arithmetic (+ − × ÷ ^, exp, ln, sqrt, round, fib …), no `eval` | `src/agent/calc.js` |
| `watch_price` | Continuous monitoring: a Chrome notification when a stock crosses a level | checked every minute by the service worker (`src/agent/watch.js`) |

### Examples and the tools the agent used

From the real runs in [`logs/`](logs/) (Claude Haiku, Dec 25, 2026; market data from the Dec 24 session):

| Example (button on the agent page) | Kind | LLM calls | Tools the agent used | Log |
|---|---|---|---|---|
| Find news about Nvidia from the last 14 days and, for each news date, show how the stock moved that day. | Multi-step research | 2 | `search_stock_news` + `get_price_history` (called together) | [01](logs/01-news-vs-price-nvidia.md) |
| If I had invested $1,000 in Microsoft 30 days ago, what would it be worth today? Show the percent gain. | Calculation on live data | 3 | `get_price_history` → `calculate` ×2 | [02](logs/02-1000-dollars-in-microsoft.md) |
| Compare today's move for Nvidia, AMD and Intel, and give me the average change. | Several lookups + math | 3 | `get_stock_price` ×3 → `calculate` | [03](logs/03-compare-nvda-amd-intc.md) |
| How has Tesla done over the last year? When did it peak and start falling, and when did it bottom out and start recovering? | Trend analysis | 2 | `analyze_trend` | [04](logs/04-tesla-journey.md) |
| Is Apple unusually low or high right now compared with how it usually moves? At what prices should I be alerted? | Learned thresholds | 3 | `get_smart_levels` → `calculate` ×3 | [05](logs/05-apple-smart-levels.md) |
| Alert me when Tesla rises 2% above its current price. | Continuous monitoring | 4 | `get_stock_price` → `calculate` → `watch_price` | [06](logs/06-alert-tesla-plus-2-percent.md) |
| What's the price of the stock XYZQW? | Error handling | 3 | `get_stock_price` (error: *"…Call find_ticker with the company name"*) → `find_ticker` (error) → honest answer, no invented price | [07](logs/07-error-unknown-ticker.md) |
| Find news about ZZZZZ from the last 14 days … compare it with different companies | Error handling | 3 | `search_stock_news` (only game guides) → `find_ticker` (error) → asks which company was meant | [08](logs/08-error-not-a-company.md) |

In runs 01–06 the agent knew the tickers, so it didn't need `find_ticker`. Runs 07 and 08 show the error path: a tool returns an error that says how to fix the call, the agent follows that advice (calls `find_ticker`), and when there is still no match it says so instead of inventing data.

Prices are delayed market data from Yahoo Finance's public chart endpoint, which is unofficial and can change. This is information, not investment advice.

## Install (2 minutes)

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked** and pick this `ai-boop` folder.
4. Pin it: click the puzzle icon in the toolbar → 📌 next to **AI Boop**.
5. Open any website. The card appears within a few seconds.

## How it works

```
                 ┌──────────────── background service worker (one per browser) ───────────────┐
 30 public  ───► │ scheduler (chrome.alarms, every 1 min) → which sources are due?             │
 sources         │ fetcher: ETag/If-Modified-Since, 15 s timeout, 4 at a time, backoff on error │
 (RSS, JSON,     │ parsers: RSS/Atom, Hacker News, Hugging Face, GitHub, Statuspage            │
 status pages)   │ store: merge → de-duplicate → resolve outages → prune (7 days / 1000 items) │
                 │ feed: rank for you → top stories · toolbar badge and mood · notifications   │
                 └───────────────────────────────┬─────────────────────────────────────────────┘
                                                 │ chrome.storage.local (single source of truth)
                       ┌─────────────────────────┼─────────────────────────┐
                 floating card (every tab)   toolbar popup       Daily Brief / Settings pages
                 Shadow DOM, live via storage.onChanged
```

- **One fetcher for the whole browser.** Tabs never fetch; they only read storage. 50 open tabs cost the same network as one.
- **Each source has its own schedule.** Status pages every 2 min, breaking news and Hacker News every 3, everything else every 5. Requests use HTTP caching, so unchanged feeds answer `304 Not Modified` with no body.
- **Failures stay local.** A broken source backs off exponentially (up to 6 h) and is shown in Settings → Sources. The others keep working.
- **Adding a source = one line** in `src/shared/config.js`.

## Project layout

```
ai-boop/
├── manifest.json               Manifest V3
├── src/shared/config.js        categories, sources, defaults, limits (single source of truth)
├── src/shared/util.js          de-dup similarity, URLs, time formatting
├── src/shared/view.js          what is visible, unread, and Boop's mood
├── src/shared/face.js          Boop's four faces (icons are drawn from it: npm run icons)
├── src/background/
│   ├── service-worker.js       scheduling, fetching, notifications, badge, messages
│   ├── sources.js              one parser per source type
│   ├── rss.js                  RSS 2.0 + Atom parser (service workers have no DOMParser)
│   ├── store.js                pure merge / de-dup / outage-resolve / prune logic
│   └── feed.js                 pure personal ranking: "For you" and "Catch me up"
├── src/agent/                  Stocks page: tracker.js, trend.js, and the agent (loop.js, tools.js, calc.js, watch.js)
├── src/content/widget.js       the floating card (closed Shadow DOM)
├── src/popup/                  toolbar popup
├── src/brief/                  Daily Brief + summarize.js (on-device AI → Claude → quick summary)
│                               schema.js (JSON schema, validator, streaming reader), gemini.js
├── src/options/                Settings: sources & health, hidden sites, AI, feedback, privacy
├── benchmark/                  step-5 benchmark: baseline tasks, runner, RESULTS.md
├── server/                     always-on monitor (GitHub Actions): monitor.mjs, notify.mjs, watchlist.json, SETUP.md
├── logs/                       Stock Agent run logs (query, LLM calls, tool calls, results)
├── tests/                      unit tests, live smoke test, end-to-end service-worker simulation
└── DESIGN.md                   the design doc: goals, decisions, trade-offs
```

## Tests

```bash
npm test             # 110 tests: parsers, de-dup, outages, ranking, backoff, structured output + regression probes
npm run smoke        # fetches all 30 live sources through the real parsers
npm run e2e          # 78 UI checks in a real headless Chrome (card, popup, brief, settings); no outside network
node tests/sw-sim.mjs  # runs the real service worker end to end against a mocked chrome.* API
```

## Benchmark: structured output across models

`benchmark/run.mjs` runs the baseline task set (`benchmark/baseline-tasks.mjs`: 10 made-up days, from a quiet day to a 70-headline day, outages, tricky characters and a prompt injection) through two or three models, using the same streaming, schema validation and single retry as the extension. It writes the results table to `benchmark/RESULTS.md`.

```bash
read -s ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY   # paste your key (it isn't shown), press Enter
npm run bench                                           # Claude Haiku 5.5 vs Claude Sonnet 5.5, 2 runs per task
# optional: also Gemini 3.8 Flash
read -s GEMINI_API_KEY && export GEMINI_API_KEY && npm run bench
npm run bench:dry                                       # free check of the pipeline with fake models
```

Columns: success (valid JSON *and* the task's content checks pass), valid-JSON rate on the first try and after the retry, median and p95 latency, median time to first token, and cost from the token counts each API reports.

## Known limitations

- Tabs that were already open when you install AI Boop show the card after you reload them.
- Pages Chrome protects (`chrome://` pages, the Chrome Web Store, the new-tab page) can't show the card.
- **Not every source has a feed.** Anthropic publishes no RSS, so AI Boop reads a community mirror of anthropic.com/news (it can lag by a few hours). LlamaIndex and The Batch have no working feed today, so they're left out rather than scraped.
- The on-device AI summary needs a one-time model download by Chrome. Until then, the Claude key or the quick summary is used.

## Privacy

AI Boop **never reads the pages you visit**. It only draws its card on top of them. It contacts
only the public sources listed above, plus `api.anthropic.com` if you add a Claude key. There is
no account, no analytics and no tracking. News stays in `chrome.storage.local` on your
computer for 7 days, and saved stories until you remove them. Listen uses a voice installed on your computer when there is one. Chrome's install warning ("read and change data on all websites") is there
because the card has to be *drawn* on every site.
