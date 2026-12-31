# Alerts on Telegram

From the [README](../README.md#alerts).

Parachute can tell you on Telegram when something happens to a protected loan. After "Turn on protection", /protect shows a "Get alerts on Telegram" link to [@parachute_alerts_bot](https://t.me/parachute_alerts_bot), which opens the bot with your account filled in. Or send it `/watch <C... account>`; `/unwatch <account>` stops one, `/unwatch` alone stops all, and `/list` shows what the chat watches.

You get an alert when a keeper rescues the loan, when its health factor is within 0.02 of your trigger, when the reserve is below what one rescue needs, when protection has been paused for over 24 h, and when your pool's oracle is more than 5% off the market ([Oracle check](oracle-check.md)). You get at most one alert of each kind per account an hour.

Alerts are off-chain only: the bot reads the chain and never signs anything. It runs as [keeper/src/alerts-service.ts](../keeper/src/alerts-service.ts) on the Italy North keeper VM. Subscriptions live in a root-only directory there (`/var/lib/parachute-alerts`, mode 0700). The bot token is set from a hidden prompt ([deploy/azure/set-alerts-secret.sh](../deploy/azure/set-alerts-secret.sh)), never from a file in the repo.

Drill (2026-12-28, testnet): `npm run drill:keeper -- --alerts-chat <id>` opened a loan, subscribed a chat and dropped the price. The public keeper Malaysia West rescued it 35 s later ([03cf1b1f](https://stellar.expert/explorer/testnet/tx/03cf1b1fdb10fe994cf7b4f84a80d83b50a21d84158b2ded569d90562f31ae96)), and Telegram took the alert 2 s after the rescue ledger closed.
