import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import plugin, { rule } from '../src/index.mjs';

const root = resolve(import.meta.dirname, '..');
const pluginPath = join(root, 'src/index.mjs');
const oxlintBin =
  process.env.OXLINT_BIN ??
  (existsSync(join(root, 'node_modules/.bin/oxlint'))
    ? join(root, 'node_modules/.bin/oxlint')
    : 'oxlint');

const PLUGIN_NAME = 'oxlint-no-unchecked-conditional-sql-write';
const RULE_NAME = 'no-unchecked-conditional-sql-write';
const DIAGNOSTIC_CODE = `${PLUGIN_NAME}(${RULE_NAME})`;

function lint(code, filename = 'fixture.ts') {
  const dir = mkdtempSync(join(tmpdir(), `${PLUGIN_NAME}-`));
  try {
    const configPath = join(dir, '.oxlintrc.json');
    const filePath = join(dir, filename);
    writeFileSync(
      configPath,
      JSON.stringify({
        categories: { correctness: 'off' },
        jsPlugins: [pluginPath],
        rules: {
          [`${PLUGIN_NAME}/${RULE_NAME}`]: 'error',
        },
      }),
    );
    writeFileSync(filePath, code);
    const result = spawnSync(oxlintBin, ['-c', configPath, '-f', 'json', filePath], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.ok(
      result.status === 0 || result.status === 1,
      `Unexpected exit code ${result.status}: ${result.stderr || result.stdout}`,
    );
    const parsed = JSON.parse(result.stdout);
    return parsed.diagnostics.filter((d) => d.code === DIAGNOSTIC_CODE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('exports plugin metadata and standalone rule', () => {
  assert.equal(plugin.meta.name, PLUGIN_NAME);
  assert.equal(plugin.rules[RULE_NAME], rule);
  assert.equal(typeof rule.create, 'function');
});

test('flags unchecked conditional UPDATE and DELETE writes that claim success or ack', () => {
  const mutation =
    "db.prepare('UPDATE jobs SET done = 1 WHERE id = ? AND lease_token = ?').bind(id, token)";
  const failingCases = [
    [
      'discarded UPDATE .run() followed by return true',
      `async function run() { await ${mutation}.run(); return true; }`,
    ],
    [
      'aliased statement .run() followed by msg.ack()',
      `async function run() { const stmt = ${mutation}; await stmt.run(); msg.ack(); }`,
    ],
    [
      'unused result variable followed by object success return',
      "async function run() { const res = await db.prepare('UPDATE docs SET body = ? WHERE id = ? AND version = ?').bind(body, id, ver).run(); return { ok: true }; }",
    ],
    [
      'conditional DELETE guarded by claim_token followed by status string return',
      "async function run() { await db.prepare('DELETE FROM claims WHERE id = ? AND claim_token = ?').bind(id, token).run(); return 'committed'; }",
    ],
    [
      'conditional UPDATE with IS guard on status followed by batch.ackAll()',
      "async function run() { const sql = 'UPDATE tasks SET owner = ? WHERE id = ? AND status IS NULL'; await db.prepare(sql).bind(owner, id).run(); batch.ackAll(); }",
    ],
    [
      'template literal SQL guarded by revision followed by { committed: true }',
      'async function run() { await db.prepare(`UPDATE items SET title = ? WHERE id = ? AND revision = ?`).bind(t, id, rev).run(); return { committed: true }; }',
    ],
    [
      'computed property access for prepare/bind/run',
      "async function run() { await db['prepare']('UPDATE jobs SET done = 1 WHERE id = ? AND state = ?')['bind'](id, 'active')['run'](); return 'completed'; }",
    ],
  ];

  for (const [label, code] of failingCases) {
    const diagnostics = lint(code);
    assert.equal(diagnostics.length, 1, `Expected 1 diagnostic for: ${label}`);
    assert.match(diagnostics[0].message, /conditional write can change zero rows/u);
  }
});

test('allows checked write receipts, non-success returns, and unconditional deletes', () => {
  const mutation =
    "db.prepare('UPDATE jobs SET done = 1 WHERE id = ? AND lease_token = ?').bind(id, token)";
  const passingCases = [
    [
      'checking receipt.meta.changes before returning',
      `async function run() { const receipt = await ${mutation}.run(); return receipt.meta.changes > 0; }`,
    ],
    [
      'checking receipt before acknowledging',
      `async function run() { const receipt = await ${mutation}.run(); if (receipt.meta.changes === 0) return false; msg.ack(); return true; }`,
    ],
    [
      'returning false after unchecked conditional write',
      `async function run() { await ${mutation}.run(); return false; }`,
    ],
    [
      'unconditional cleanup DELETE without concurrency predicate',
      "async function run() { await db.prepare('DELETE FROM sessions WHERE expired = 1').run(); return true; }",
    ],
    [
      'INSERT statement does not trigger rule',
      "async function run() { await db.prepare('INSERT INTO jobs (id, status) VALUES (?, ?)').bind(id, 'open').run(); return true; }",
    ],
    [
      'using RETURNING with .first() instead of discarded .run()',
      "async function run() { const row = await db.prepare('UPDATE jobs SET done = 1 WHERE id = ? AND generation = ? RETURNING id').bind(id, gen).first(); if (!row) return false; msg.ack(); return true; }",
    ],
  ];

  for (const [label, code] of passingCases) {
    const diagnostics = lint(code);
    assert.deepEqual(diagnostics, [], `Expected 0 diagnostics for: ${label}`);
  }
});
