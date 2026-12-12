# fantasy-browser-worker

Node.js bots that carry out fantasy football actions on ESPN: setting lineups, claiming waivers, picking in the draft room and handling trades. Each action is read back from ESPN to confirm it landed.

This project is unofficial and not affiliated with ESPN or Disney. It is for personal use on your own leagues. Read the [disclaimer and scope](https://github.com/cvillarr23/fantasy-project/blob/main/DISCLAIMER.md) before using it.

## Where it fits

The worker is the execution half of the platform. [`fantasy-core-pipeline`](https://github.com/cvillarr23/fantasy-core-pipeline) decides and publishes actions to RabbitMQ. The worker consumes them, writes to ESPN through its REST API, a Playwright browser or the draft-room WebSocket, then records the outcome in Postgres.

```mermaid
flowchart LR
    core["fantasy-core-pipeline"] -->|"queue messages"| mq[("RabbitMQ")]
    mq --> worker["browser worker<br/>src/index.js"]
    launcher["core job launcher"] -->|"node src/bots/*.js"| worker
    worker -->|"REST, Playwright,<br/>WebSocket"| espn(["ESPN"])
    worker --> pg[("Postgres")]
    worker <--> redis[("Redis")]
```

## Quick start

You need Node.js 20, a RabbitMQ broker and a Postgres database that has the core pipeline's schema.

```bash
npm install
npx playwright install chromium
export DRY_RUN=true   # plus the settings under Configuration
npm start
```

`npm start` runs `node src/index.js`, which consumes the action queues. With `DRY_RUN=true` no bot writes to ESPN.

To run one bot without the queue, call its file. This reads and scores the incoming trade offers and writes nothing:

```bash
node src/bots/trade_inbox.js --check
```

## Configuration

Set these in the process environment. The worker doesn't load a `.env` file.

| Variable | Purpose |
|---|---|
| `AMQP_URL` | RabbitMQ connection URL. |
| `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Postgres connection. |
| `REDIS_HOST`, `REDIS_PORT` | Redis, used for the draft feed and notification de-duplication. |
| `CORE_PIPELINE_URL` | Base URL of the core API, used for trade scoring. |
| `TRIGGER_API_KEY` | Sent to the core API as `X-API-Key`. |
| `ESPN_LEAGUE_ID`, `ESPN_TEAM_ID`, `CURRENT_YEAR` | The league, your team and the season. |
| `ESPN_S2`, `SWID` | Your ESPN session cookies. |
| `DRY_RUN` | Set `true` to stop writes to ESPN, or `false` to allow them. Only `false`, `0` and `no` allow writes. When unset, the lineup bot writes and the waiver, draft and trade bots stay in dry run. Set it explicitly. |

See the [configuration reference](docs/configuration.md) for every variable.

## Development

```bash
npm test          # Jest
npm run lint      # ESLint
npm run format    # Prettier
```

CI also runs `bash scripts/test-check-publish-head.sh`. Pushes to `main` publish `ghcr.io/cvillarr23/fantasy-browser-worker:latest` and a tag for the commit SHA. See [Development](docs/development.md) for the source layout and scripts.

## Documentation

The full documentation is in [`docs/`](https://github.com/cvillarr23/fantasy-browser-worker/tree/main/docs): [how bots run](docs/how-bots-run.md), [each bot](docs/bots/index.md), [queue message contracts](docs/message-contracts.md), [telemetry](docs/telemetry.md) and [what the project has confirmed about ESPN's undocumented endpoints](docs/espn/index.md).

## License

[MIT](LICENSE). Third-party dependencies keep their own licenses; see the [third-party notices](THIRD_PARTY_NOTICES.md).
