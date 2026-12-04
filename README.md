# RelevanceLab

RelevanceLab scores a ranked list against human relevance judgements. It calculates Precision@K, Recall@K, mean reciprocal rank, and NDCG@K, and it stores each evaluation run with an auditable snapshot.

The service is deterministic. It does not ask a language model whether a result is relevant.

## What it does

1. Create a dataset.
2. Add queries.
3. Store qrels: one relevance grade per `(query, document)` pair.
4. Create one or more named rankings for the systems under test.
5. Submit each ranking's ordered hits per query.
6. Run an evaluation at a chosen K and threshold.
7. Read the frozen run back by id.

Qrels are independent of rankings, so several systems can be scored against the same labels. A relevant document that a system never returned still lowers recall and NDCG.

## Stack

- Node.js 22+
- Express 5
- PostgreSQL and Prisma
- Zod for request and environment validation
- Vitest and Supertest
- Pino for logs
- Strict TypeScript

## Layout

```text
src/metrics/ranking.ts     pure metric version 1 and version 2 functions
src/services/evaluation.ts dataset, qrel, ranking, and run workflow
src/repositories/          in-memory and Prisma persistence
src/routes/                HTTP adapters
prisma/                    schema and migrations
docs/metrics.md            formulas and worked numbers
docs/architecture.md       request path and data model
```

A request passes through Zod, a controller, the evaluation service, and a repository. Metric code never talks to the database. The formula version, K, threshold, and the hit/qrel snapshot used are stored on every run. See [docs/architecture.md](docs/architecture.md) and [docs/metrics.md](docs/metrics.md).

## Configure and run

```bash
npm install
npm run db:start
cp .env.example .env
npm run db:generate
npm run db:deploy
npm run dev
```

`docker compose` publishes Postgres on `127.0.0.1:55433` with trust authentication, for local development only. The API listens on `127.0.0.1:3000` unless `PORT` is set.

## Tests

The Postgres suites use the existing Compose Postgres service with a dedicated disposable database, `relevancelab_test`.

Copy the test environment file once:

```bash
cp .env.test.example .env.test
```

`.env.test` is ignored and must not be committed. Vitest loads it automatically before importing test files. Shell environment variables take precedence over its values. It points both `DATABASE_URL` and `TEST_DATABASE_URL` at `relevancelab_test`.

One command starts Postgres, generates the Prisma client, recreates `relevancelab_test`, applies all existing migrations, and runs the full suite:

```bash
npm run test:db
```

`db:test:reset` drops and recreates only `relevancelab_test`; it never touches `relevancelab_dev`. Manual workflow:

```bash
npm run db:start
npm run db:test:generate
npm run db:test:reset
npm run db:test:deploy
npm test
```

Metric and HTTP tests use the in-memory repository. `npm test` loads `.env.test` and requires the generated Prisma client plus a prepared test database; `npm run test:db` handles all preparation.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Process health |
| GET | `/openapi.json` | OpenAPI document |
| POST | `/api/datasets` | Create a dataset |
| GET | `/api/datasets` | List datasets newest first with cursor pagination |
| GET | `/api/datasets/:id` | Dataset with queries, qrels, and ranking names |
| POST | `/api/datasets/:id/queries` | Add a query |
| POST | `/api/datasets/:id/rankings` | Create a named ranking |
| PUT | `/api/queries/:queryId/judgements` | Replace the query qrels |
| PUT | `/api/rankings/:id/queries/:queryId/hits` | Replace that query's ranked hits |
| GET | `/api/rankings/:id/evaluations` | List a ranking's runs newest first with cursor pagination |
| POST | `/api/evaluations` | Evaluate a ranking and store the run |
| GET | `/api/evaluations/:id` | Read a stored run unchanged |
| POST | `/api/comparisons` | Compare two compatible stored runs |

Successful responses use `{ "success": true, "data": {}, "meta": {} }`. Failures use `{ "success": false, "error": { "code", "message", "details?", "requestId" } }` with a non-200 status.

### Example

```bash
# 1. Dataset and query
curl -s -X POST http://127.0.0.1:3000/api/datasets \
  -H 'Content-Type: application/json' \
  -d '{"name":"sample"}'

curl -s -X POST http://127.0.0.1:3000/api/datasets/DATASET_ID/queries \
  -H 'Content-Type: application/json' \
  -d '{"queryText":"postgres indexing"}'

# 2. Qrels for that query
curl -s -X PUT http://127.0.0.1:3000/api/queries/QUERY_ID/judgements \
  -H 'Content-Type: application/json' \
  -d '{"judgements":[{"documentId":"doc-a","relevanceGrade":3,"reviewer":"ada"},{"documentId":"doc-b","relevanceGrade":2,"reviewer":"ada"}]}'

# 3. A named ranking and its hits
curl -s -X POST http://127.0.0.1:3000/api/datasets/DATASET_ID/rankings \
  -H 'Content-Type: application/json' \
  -d '{"name":"system-a"}'

curl -s -X PUT http://127.0.0.1:3000/api/rankings/RANKING_ID/queries/QUERY_ID/hits \
  -H 'Content-Type: application/json' \
  -d '{"hits":[{"documentId":"doc-a","rank":1},{"documentId":"doc-b","rank":2}]}'

# 4. Evaluate
curl -s -X POST http://127.0.0.1:3000/api/evaluations \
  -H 'Content-Type: application/json' \
  -d '{"rankingId":"RANKING_ID","k":10}'
```

Grades are integers from 0 to 3. `binaryThreshold` defaults to 2. Judged grades at or above the threshold count as relevant for precision, recall, and MRR. NDCG uses the raw grade. Unjudged hits are never binary-relevant, but they occupy precision positions and contribute zero NDCG gain. Hits are exactly `1..n` with no gaps. The exact formulas, version 1 versus version 2, and worked values are in [docs/metrics.md](docs/metrics.md).

### Listing

Both listings use keyset pagination ordered by `createdAt` descending, then `id` descending. `limit` is 1 to 50 and defaults to 20. The response metadata is `{ "limit", "hasMore", "nextCursor" }`; pass `nextCursor` back as `cursor` to fetch the next page. A cursor is opaque and specific to one listing endpoint, so a cursor from another listing is rejected with `400`.

```bash
curl -s 'http://127.0.0.1:3000/api/datasets?limit=20'
curl -s 'http://127.0.0.1:3000/api/rankings/RANKING_ID/evaluations?limit=20&cursor=CURSOR'
```

Run listings return aggregate metrics only. `GET /api/evaluations/:id` still returns the full frozen snapshot.

### Comparison

```bash
curl -s -X POST http://127.0.0.1:3000/api/comparisons \
  -H 'Content-Type: application/json' \
  -d '{"baselineRunId":"BASELINE_ID","candidateRunId":"CANDIDATE_ID"}'
```

Runs are compatible only when they share the same dataset, `k`, `binaryThreshold`, and `metricVersion`; otherwise the response is `409`. Values come from the stored runs, never from a recomputation. Each metric returns `baseline`, `candidate`, and `delta`, where `delta` is `candidate - baseline` and is `null` when either side is `null`. The response also includes each run's `queryCount`. Queries missing from one side appear once with `null` values and a `null` delta on that side, so a changed query population is visible rather than treated as zero.

## Decisions

- Human labels are the only relevance signal. Mixing in a model score would make the numbers impossible to check by hand.
- Qrels are query-level, not attached to a result row. That is what makes comparing two systems honest.
- Version 2 recall and IDCG count relevant qrels that were never retrieved. A missing document cannot inflate a score.
- Precision uses `k` as the denominator, including empty slots, which is the trec_eval convention. A system that returns two good results for K = 10 is not scored as precision 1.
- Recall is null when the query has no relevant qrel, so those queries do not pull the average toward zero or toward one.
- Unjudged hits keep their precision slot and contribute zero NDCG gain, but they are never binary-relevant, even at threshold 0. Leaving them out of the denominator would reward missing labels.
- One qrel per `(query, document)`. Replacing a grade updates that row; a duplicate document in one request is a 409.
- Each run freezes `metricVersion`, `k`, `binaryThreshold`, and the hit and qrel snapshot in the stored JSON.
- Listings use keyset cursors on `(createdAt, id)` instead of offsets, so inserts cannot shift a page and repeat or skip rows. Cursors name their resource and are rejected by other listings.
- Comparison reads the stored run documents. It never recomputes metrics with current qrels or hits, and it does not treat a missing query population as zero.

## Limitations

- There is no authentication, multi-tenancy, or rate limit.
- There is no endpoint to delete a dataset, query, qrel, or ranking yet. Qrels and ranking hits can be replaced wholesale.
- The API does not import external qrels files. Labels are entered through the judgement endpoint.
- One grade per document cannot represent annotator disagreement. A second reviewer for the same pair replaces the grade through the PUT endpoint.
- The Postgres integration suites use the disposable `relevancelab_test` database configured in `.env.test`. `npm run test:db` recreates it before each run, so point `TEST_DATABASE_URL` only at a database you can wipe.
- The Dockerfile builds the image. Local development runs the API with Node and uses Compose only for Postgres.
