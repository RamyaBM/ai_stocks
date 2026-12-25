# Always-on stock alerts (no laptop needed)

GitHub runs `server/monitor.mjs` every 10 minutes on weekdays during US market hours, for free.
For each stock in `server/watchlist.json` it learns the company's **smart levels** from its last 2 years
(its usual pullback, its usual rally, its 52-week high and low, its usual daily move) and sends you an alert
on **Telegram** and/or **email** when the price reaches one, with a short AI summary of recent news.

Setup takes about 15 minutes, once.

## 1. Put the project on GitHub
Upload the whole `ai-boop` folder as your repository (the `.github` folder must be at the top level).
The folder starts with a dot, so it's hidden in Finder: press **Cmd+Shift+.** to see it.

## 2. Telegram (recommended: alerts on your phone)
1. In Telegram, search for **@BotFather**, send `/newbot`, and follow the steps. It gives you a **bot token** like `123456:ABC...`.
2. Open your new bot, press **Start**, and send it `hi`.
3. Find your chat id. On your Mac, in the `ai-boop` folder:
   ```
   read -s "TELEGRAM_BOT_TOKEN?Paste the bot token: " && export TELEGRAM_BOT_TOKEN && echo
   node server/monitor.mjs --chat-id
   ```
   It prints `TELEGRAM_CHAT_ID=...`.

## 3. Email (optional)
Gmail works with an **app password** (your Google account needs 2-step verification):
Google Account → Security → 2-Step Verification → **App passwords** → create one for "AI Boop".
You'll use: host `smtp.gmail.com`, port `465`, user = your Gmail address, password = the 16-letter app password.

## 4. Add the secrets on GitHub
Repository → **Settings → Secrets and variables → Actions → New repository secret**. Add the ones you use:

| Secret | Value |
|---|---|
| `ANTHROPIC_API_KEY` | your Claude key (for the AI "why it may be moving" summary; optional) |
| `TELEGRAM_BOT_TOKEN` | from BotFather |
| `TELEGRAM_CHAT_ID` | from step 2.3 |
| `SMTP_HOST` | `smtp.gmail.com` |
| `SMTP_PORT` | `465` |
| `SMTP_USER` | your Gmail address |
| `SMTP_PASS` | the app password |
| `ALERT_EMAIL_TO` | where to send (optional; defaults to `SMTP_USER`) |

Secrets are encrypted and never shown in your code or logs.

## 5. Turn it on and test
1. Repository → **Actions** tab → enable workflows if GitHub asks.
2. Click **Stock watch** → **Run workflow** → mode **test** → **Run workflow**. You should get "✅ AI Boop stock watch is connected" within a minute.
3. Run it again with mode **simulate-drop** (or **simulate-rise**): it uses the first stock's real 2-year history and smart levels, but pretends today's price fell (or rose) past its level, and sends that alert marked **🧪 SIMULATED**. Nothing is saved, so real alerts later aren't affected. This works on weekends and holidays, and is good for your demo video.
4. Mode **force** re-sends real alerts for whatever signals are active right now.

After that it runs by itself. Each alert is sent once and re-arms after the price moves back inside its usual range.

## Choose your stocks
Edit `server/watchlist.json` on GitHub (pencil icon) and commit:
```json
{
  "stocks": ["AAPL", "NVDA", "MSFT"],
  "explain_with_ai": true,
  "fixed_levels": [{ "symbol": "AAPL", "below": 180, "above": 260 }]
}
```
`fixed_levels` is optional: your own exact prices, on top of the smart levels.

## Good to know
- GitHub's schedule can run a few minutes late at busy times, and stops scheduled runs after 60 days with no activity in the repository (a commit turns it back on).
- Prices are delayed market data from Yahoo Finance. Alerts tell you something unusual happened, with context; they are not advice to buy or sell.
- Try it on your Mac first: `node server/monitor.mjs --dry-run` shows what it would send without sending anything.
- Simulate on your Mac: `node server/monitor.mjs --simulate=drop --symbols=AAPL` (also `rise` or `bigday`). Without Telegram/email settings it just prints the alert; with them it really sends it, marked SIMULATED.
