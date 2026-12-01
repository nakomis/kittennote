# KittenNote data model

One DynamoDB table, `kittennote-{env}`, on-demand, PITR on, `RETAIN` in prod.
Keys are `pk`/`sk` (strings). Two GSIs:

- **GSI1** (`gsi1pk`, `gsi1sk`) — lookups by alternate id: note by id, user by email.
- **GSI2** (`gsi2pk`, `gsi2sk`) — the change feed: `gsi2pk = NB#{notebookId}`, `gsi2sk` = zero-padded seq
  (12 digits), so `gsi2sk > :cursor` reads changes in order.

| Entity | pk | sk | gsi1 | gsi2 | Attributes |
|---|---|---|---|---|---|
| User | `USER#{sub}` | `PROFILE` | `EMAIL#{lowercased email}` / `USER` | — | `email`, `displayName`, `createdAt` |
| Notebook | `NB#{id}` | `META` | — | `NB#{id}` / seq | `name`, `ownerId`, `seq` (counter), `createdAt`, `updatedAt`, `deleted` |
| Access | `USER#{sub}` | `NBACCESS#{notebookId}` | — | — | `role` (`owner`/`write`/`read`), `createdAt` |
| Share | `NB#{notebookId}` | `SHARE#{sub}` | — | — | `email`, `role`, `createdAt` |
| Note | `NB#{notebookId}` | `NOTE#{id}` | `NOTE#{id}` / `NOTE` | `NB#{notebookId}` / seq | see below |

**Note attributes:** `id`, `notebookId`, `title`, `doc` (JSON string, or absent when `docKey` is set),
`docKey` (S3 key `docs/{noteId}/{version}.json` for docs over 300 KB), `plainText` (truncated to 100 KB),
`tags` (string list), `attachments` (map), `version` (starts at 1, +1 per write), `seq`, `createdAt`,
`updatedAt`, `trashedAt`, `sourceUrl`, `deleted` (tombstone), `thumbnailId` (first image attachment the
doc references, derived on write), `writtenAt`, `supersedes` (see below).

Every row in the change feed (notes, tombstones and META) also carries `writtenAt` — the server clock at
the write, never a client or imported timestamp — and `supersedes`, the seqs this row overwrote at the same
key (the previous row's `supersedes` plus its seq, last 50 kept). On META, the feed position is `gsi2sk`;
its `seq` attribute is the allocation counter.

## Writes

Every write that changes a notebook or note:

1. `UpdateItem NB#{id}/META ADD seq 1 RETURN UPDATED_NEW` → the new seq.
2. Write the item with that seq as `seq` and `gsi2sk`, plus `writtenAt` and `supersedes`.

Two concurrent writes get different seqs, so neither is lost. Anything slow (e.g. writing an oversized doc
to S3) happens before step 1, to keep the window between 1 and 2 short.

### Sync gaps

Because 1 and 2 are separate, seq N+1 can be visible in GSI2 while N is still in flight (or N's row has
not yet propagated to the index). A cursor that moved past N would never return it. So sync walks each
notebook's feed in seq order and, at a gap, decides whether the missing seq could still arrive:

- **Overwritten** — the seq appears in some read row's `supersedes`: the row was rewritten since, and its
  newer seq is what counts. Not a gap.
- **Fresh** — otherwise, if the row after the gap has `writtenAt` within the last **30 s**, the write may
  still land: stop there. The rows after the gap are withheld and the notebook's cursor stays at the last
  contiguous seq. This is not a page boundary, so `hasMore` stays false; the next ordinary sync gets them.
- **Permanent** — if the row after the gap is older than 30 s (or has no `writtenAt`), the missing write
  crashed or its conditional write failed (the Lambda times out at 29 s): skip the gap.

Seqs allocated beyond the last row in the feed (META's counter ahead of every row) are fine: the cursor
is the highest contiguous seq returned. Lineage is capped at 50, so a row rewritten more than 50 times
since a client's cursor can delay that client by up to 30 s — a delay, never a loss.

Note updates are conditional on `version = :baseVersion`; on `ConditionalCheckFailedException` the API writes a
conflict copy (new id, same notebook, title suffixed) and returns both.

Sharing writes the `SHARE#` row and the grantee's `NBACCESS#` row in one `TransactWriteItems`; revoking deletes
both. Notebook creation writes `META` and the owner's `NBACCESS#` row in one transaction.

A move writes the note under the new notebook (new seq there) and replaces the old item with a tombstone
(`deleted: true`, new seq in the old notebook) in one transaction. The gsi1 row moves with it.

**Reserved words:** `name`, `role`, `size`, `deleted`, `version`, `status`, `seq`… always use
`ExpressionAttributeNames` placeholders in every expression.

## S3 (`kittennote-attachments-{account}-{env}`)

- `attachments/{sha256}` — attachment bytes, content-addressed
- `docs/{noteId}/{version}.json` — oversized note bodies

Private, SSE-S3, versioning off (content-addressed objects never change), CORS for the web origin
(and `http://localhost:3000` on sandbox only) for PUT/GET.
