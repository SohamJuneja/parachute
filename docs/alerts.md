# Alerts on Telegram

From the [README](../README.md#alerts).

Parachute can tell you on Telegram when something happens to a protected loan. After "Turn on protection", /protect shows a "Get alerts on Telegram" link to [@parachute_alerts_bot](https://t.me/parachute_alerts_bot), which opens the bot with your account filled in. Or send it `/watch <C... account>`; `/unwatch <account>` stops one, `/unwatch` alone stops all, and `/list` shows what the chat watches.

You get an alert when a keeper rescues the loan, when its health factor is within 0.02 of your trigger, when the reserve is below what one rescue needs, when protection has been paused for over 24 h, and when your pool's oracle is more than 5% off the market ([Oracle check](oracle-check.md)). A rescue alert comes at most once an hour per account. Each of the others comes when its condition starts, then at most once a day while it holds or keeps coming back (on the demo pool every visitor's crash demo brings loans near their trigger for about 30 s); only a worse state, under the trigger or paused, is sent sooner, and not within the hour ([packages/core/src/alerts.ts](../packages/core/src/alerts.ts)).

Alerts are off-chain only: the bot reads the chain and never signs anything. It runs as [keeper/src/alerts-service.ts](../keeper/src/alerts-service.ts) on the Italy North keeper VM. Subscriptions live in a root-only directory there (`/var/lib/parachute-alerts`, mode 0700). The bot token is set from a hidden prompt ([deploy/azure/set-alerts-secret.sh](../deploy/azure/set-alerts-secret.sh)), never from a file in the repo.

Drill (2026-12-28, testnet): `npm run drill:keeper -- --alerts-chat <id>` opened a loan, subscribed a chat and dropped the price. The public keeper Malaysia West rescued it 35 s later ([03cf1b1f](https://stellar.expert/explorer/testnet/tx/03cf1b1fdb10fe994cf7b4f84a80d83b50a21d84158b2ded569d90562f31ae96)). The alerts service's journal on the VM still has its line for that alert (the chat id left out):

```
{"t":"2026-12-28T20:41:23.566Z","level":"info","msg":"alert sent","kind":"rescued","account":"CBGAWMRRHGPCC5IOHSGCF6TWDQITMAIM35OLFII7WLYP44CR6ZNKUWE3","tx":"03cf1b1fdb10fe994cf7b4f84a80d83b50a21d84158b2ded569d90562f31ae96","keeper":"Malaysia West","ledgerClosedAt":"2026-12-28T20:41:21Z","telegramDate":"2026-12-28T20:41:23.000Z","delayS":2}
```

The rescue ledger's close time is 20:41:21 UTC, and Telegram dated the message 20:41:23 UTC. Both are whole seconds on different clocks (the ledger header's and Telegram's), so the alert reached Telegram about 2 s after the ledger's close time. That is when Telegram accepted it, not when a phone showed it: the chat below shows it at 02:11 IST (20:41 UTC), to the minute.

![The rescue alert for 03cf1b1f in the Telegram chat, at 02:11 IST on 29 Dec 2026](telegram-rescue-alert.png)
