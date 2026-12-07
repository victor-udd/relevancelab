# Architecture

RelevanceLab is one Node.js process. It stores datasets, queries, human relevance grades (qrels), and named rankings, then computes ranking metrics. Nothing in the scoring path calls a model. The labels are the ground truth.

```text
HTTP request
    |
Zod validation
    |
Controller
    |
Evaluation service
    |                 |
    |            Ranking metrics (pure functions)
    |
Repository
    |
PostgreSQL
```

The HTTP layer depends on a repository object. Production uses Prisma. Tests use an in-memory repository, and a separate suite uses Postgres when `.env.test` or the shell provides `TEST_DATABASE_URL`. Metric functions do not know about HTTP or the database. They receive ordered hits and a qrel map and return numbers.

## Domain model

- `Dataset` groups queries and rankings.
- `Query` belongs to one dataset and holds only the query text.
- `Judgement` is a qrel: a grade for a `(queryId, documentId)` pair. It is not attached to a ranking, so several systems can be scored against the same labels. The pair is unique; replacing a grade updates that row.
- `Ranking` is a named ordered list for one dataset and one system under test. Ranking names are unique within a dataset.
- `RankingHit` is a `(documentId, rank)` pair for one `(ranking, query)`. Ranks are exactly `1..n` with no gaps. Document ids and ranks are unique within that ranking/query. A hit may cite a document with no qrel.
- `EvaluationRun` points at a `Ranking` and freezes `k`, `binaryThreshold`, `metricVersion`, and the metric document.

Deleting a dataset cascades to its queries, qrels, rankings, hits, and runs. Deleting or replacing a qrel does not rewrite an existing run.

## Evaluation transaction

The repository reads the ranking, its hits, and the qrels for the dataset's queries inside one repeatable-read transaction. Those rows become an in-memory snapshot. The service then computes metrics with pure functions and inserts the run. The stored JSON contains, per query:

- each hit's `documentId`, `rank`, `relevanceGrade` or `null`, and whether it was judged;
- every qrel that was not retrieved, with its grade;
- the ids of relevant qrels that were missing from the list.

That snapshot is the audit record. Reading an old run returns the numbers computed at the time and does not recompute them with current qrels, current hits, or current code.

## Health and readiness

`GET /health` is a liveness check. It reports that the process is running and does not touch PostgreSQL.

`GET /ready` is a readiness check. On each request it runs `SELECT 1` through the Prisma readiness probe. A successful probe returns `200`; a database error or timeout returns `503` with the generic `NOT_READY` error. Error details are logged, not returned to the caller.

The readiness probe races the query against a 2-second application-level deadline. The deadline determines the HTTP result; it does not cancel the database query or connection work already in progress. A failed readiness check is independent of `/health`.

## Listing and comparison

Dataset and evaluation-run listings use keyset pagination rather than offsets. Both order by `createdAt` descending, then `id` descending, and fetch `limit + 1` rows so `hasMore` is known without a count query. The cursor is a base64url-encoded `{ v, resource, createdAt, id }` payload. The next page uses:

```text
createdAt < cursor.createdAt
OR (createdAt = cursor.createdAt AND id < cursor.id)
```

`resource` ties a cursor to one listing endpoint; a cursor from the other listing is rejected. UUID tie-breaking uses canonical string comparison, which matches PostgreSQL's UUID byte ordering, so the in-memory and Postgres repositories produce the same page sequence even when timestamps collide at millisecond precision. Concurrent inserts that sort before a cursor do not appear in later pages; listings do not promise snapshot isolation.

`Dataset` has no `(createdAt, id)` index. Dataset listing therefore sorts the table instead of walking an index. This is an accepted trade-off because dataset volume is expected to be small. `EvaluationRun` already has a `(rankingId, createdAt)` index for per-ranking listings. Add a dataset index if dataset volume makes the sort measurable.

Comparison loads both stored runs and checks dataset, `k`, `binaryThreshold`, and `metricVersion`; a mismatch is a `409`. It returns the stored aggregate metrics and the union of per-query metrics, with `delta = candidate - baseline`. A `null` on either side yields a `null` delta. Runs may contain different query populations; the response reports each side's `queryCount` and keeps missing queries as explicit `null` values instead of treating them as zero. Nothing is recomputed from current qrels or hits.

## What this process does not do

It does not retrieve documents, call a search engine, or decide that a result is relevant. Those systems stay outside. This API only scores lists it is given. There is no authentication or authorization, no multi-tenancy, and no rate limiting. Do not expose the service publicly or to an untrusted network without appropriate controls. Helmet headers, CORS, request validation, and the default loopback bind are not access controls; the loopback default is a development convenience, not a security boundary.

## Metric versions

Version 1 is kept for the original fixtures and old runs. It only sees documents submitted in the query's result list.

Version 2 is used for all new runs. Recall divides by all relevant qrels for the query, including documents the ranking never returned. The NDCG ideal list is built from all qrels, so a relevant document that was never retrieved lowers the score. Unjudged hits occupy a precision position, contribute zero NDCG gain, and are never binary-relevant.

See [metrics.md](metrics.md) for the formulas and worked values.
