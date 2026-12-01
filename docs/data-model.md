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
`updatedAt`, `trashedAt`, `sourceUrl`, `deleted` (tombstone).

## Writes

Every write that changes a notebook or note:

1. `UpdateItem NB#{id}/META ADD seq 1 RETURN UPDATED_NEW` → the new seq.
2. Write the item with that seq as `seq` and `gsi2sk`.

Gaps in the seq (a crash between 1 and 2) are harmless: the cursor only ever moves to a seq that was read.
Two concurrent writes get different seqs, so neither is lost.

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
