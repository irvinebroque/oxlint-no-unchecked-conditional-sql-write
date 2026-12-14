# oxlint-no-unchecked-conditional-sql-write

Oxlint plugin that flags conditional SQL `UPDATE` and `DELETE` `.run()` calls whose result is discarded before returning success or acknowledging a queue message.

## The Problem

Optimistic concurrency checks and lease/claim fences rely on conditional predicates such as `WHERE id = ? AND version = ?` or `WHERE id = ? AND lease_token = ?`. When a concurrent writer has already advanced the version, revoked the lease, or transitioned the row's status, SQLite/D1 does **not** throw an error—the statement succeeds with `meta.changes === 0`.

If you ignore the `.run()` receipt and still return `true`, `{ ok: true }`, `'committed'`, or call `msg.ack()`:

- **Lost updates and silent write drops**: callers believe their mutation committed when zero rows actually changed.
- **Broken lease fencing**: a worker whose lease expired still acknowledges its queue message and reports completion even though another worker owns the job.
- **Corrupted state machines**: downstream steps proceed on the assumption that a guarded transition (`WHERE status = 'pending'`) took effect when it did not.

## Problematic Code

### Discarding `.run()` before returning a success value

```ts
export async function completeJob(db: D1Database, id: string, token: string) {
  // Succeeds with 0 changed rows if the lease expired or was reassigned.
  await db
    .prepare('UPDATE jobs SET done = 1 WHERE id = ? AND lease_token = ?')
    .bind(id, token)
    .run();
  return true;
}
```

### Ignoring `.run()` before acknowledging a queue message

```ts
export async function handleJob(db: D1Database, msg: Message<Job>) {
  const stmt = db
    .prepare('UPDATE tasks SET state = ? WHERE id = ? AND version = ?')
    .bind('done', msg.body.id, msg.body.version);
  await stmt.run();
  // Acknowledges the message even when version mismatched and nothing updated.
  msg.ack();
}
```

### Assigning the receipt without inspecting it

```ts
export async function releaseClaim(db: D1Database, id: string, claimToken: string) {
  // `receipt` is bound but never checked before claiming success.
  const receipt = await db
    .prepare('DELETE FROM claims WHERE id = ? AND claim_token = ?')
    .bind(id, claimToken)
    .run();
  return { ok: true };
}
```

The rule inspects `UPDATE` and `DELETE` statements whose `WHERE` clause tests `version`, `revision`, `lease_token`, `claim_token`, `generation`, `status`, or `state` (with `=` or `IS`), and flags discarded or unused `.run()` results that can reach `return true`, `return 'committed' | 'success' | 'completed'`, `return { ok: true | success: true | committed: true }`, or `.ack()` / `.ackAll()`.

## Safe Alternatives

### Check `meta.changes` before reporting success

```ts
export async function completeJob(db: D1Database, id: string, token: string) {
  const receipt = await db
    .prepare('UPDATE jobs SET done = 1 WHERE id = ? AND lease_token = ?')
    .bind(id, token)
    .run();
  return receipt.meta.changes > 0;
}
```

### Abort or retry if zero rows were modified

```ts
export async function handleJob(db: D1Database, msg: Message<Job>) {
  const receipt = await db
    .prepare('UPDATE tasks SET state = ? WHERE id = ? AND version = ?')
    .bind('done', msg.body.id, msg.body.version)
    .run();
  if (receipt.meta.changes === 0) {
    msg.retry();
    return;
  }
  msg.ack();
}
```

### Use `RETURNING` with `.first()` to verify the affected row

```ts
export async function releaseClaim(db: D1Database, id: string, claimToken: string) {
  const deleted = await db
    .prepare('DELETE FROM claims WHERE id = ? AND claim_token = ? RETURNING id')
    .bind(id, claimToken)
    .first();
  return { ok: deleted !== null };
}
```

## Usage

Install the plugin alongside Oxlint:

```sh
npm install -D oxlint oxlint-no-unchecked-conditional-sql-write
```

Add it to your `.oxlintrc.json`:

```json
{
  "jsPlugins": ["oxlint-no-unchecked-conditional-sql-write"],
  "rules": {
    "oxlint-no-unchecked-conditional-sql-write/no-unchecked-conditional-sql-write": "error"
  }
}
```

### Programmatic usage

```js
import { rule } from 'oxlint-no-unchecked-conditional-sql-write';

export default {
  meta: { name: 'my-plugin' },
  rules: {
    'no-unchecked-conditional-sql-write': rule,
  },
};
```

## Development

```sh
npm install
npm test
```

## License

MIT © Brendan Irvine-Broque — see [LICENSE](LICENSE).
