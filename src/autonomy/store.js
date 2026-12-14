import { createRequire } from 'node:module'
import { mkdirSync, openSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { check } from '../core.js'
import { sha256 } from '../store/sync.js'
import { digest, encode, analyze } from './proofs.js'

const require = createRequire(import.meta.url)

export function identity(goal, program) {
  const { shape } = analyze(program)
  const params = program.functions[program.entry].params
  return { goal, params, id: digest([goal, params, shape]) }
}

// One database per trusted host directory. Keep policy, preferences and
// history scoped by project even when the host enables skill transfer.
export function openStore({ directory, project, share }) {
  const { DatabaseSync } = require('node:sqlite')
  const owner = sha256(project)
  let file = ':memory:'
  if (directory !== undefined) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    file = join(directory, 'autonomy-v1.sqlite')
    closeSync(openSync(file, 'a', 0o600))
  }
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS skills (
        owner TEXT, id TEXT, goal TEXT, body TEXT, evidence INTEGER, shared INTEGER,
        PRIMARY KEY(owner,id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS preferences (
        owner TEXT, id TEXT, vote INTEGER, PRIMARY KEY(owner,id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS actions (
        seq INTEGER PRIMARY KEY, owner TEXT, goal TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS recent ON actions(owner,seq);
    `)
  } catch (e) {
    db.close()
    throw e
  }
  function atomic(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  // data_version changes after a commit from another connection. Local
  // writes invalidate the snapshot only when skills or preferences change.
  const version = db.prepare('PRAGMA data_version')
  let snapshot
  function catalog() {
    const revision = version.get().data_version
    if (snapshot?.revision === revision) return snapshot.skills
    const rows = db
      .prepare(
        `
      SELECT s.*, COALESCE(p.vote,0) AS vote
      FROM skills s LEFT JOIN preferences p ON p.owner=? AND p.id=s.id
      WHERE s.owner=? OR (? AND s.shared=1)
      ORDER BY (s.owner=?) DESC, s.evidence DESC, s.id LIMIT 513
    `,
      )
      .all(owner, owner, Number(share), owner)
    check(rows.length <= 512, 'LIMIT', 'Too many visible skills')
    const skills = new Map()
    for (const { id, goal, body, owner: author, vote, evidence } of rows) {
      if (skills.has(id)) continue
      const program = JSON.parse(body)
      const info = identity(goal, program)
      check(id === info.id, 'DIGEST', 'Stored skill does not match its identity')
      skills.set(id, { ...info, program, local: author === owner, vote, evidence })
    }
    snapshot = { revision, skills }
    return skills
  }

  function record(goal) {
    db.prepare('INSERT INTO actions(owner,goal) VALUES (?,?)').run(owner, goal)
    db.prepare(
      `DELETE FROM actions WHERE owner=? AND seq NOT IN
      (SELECT seq FROM actions WHERE owner=? ORDER BY seq DESC LIMIT 256)`,
    ).run(owner, owner)
  }
  function history() {
    return db
      .prepare('SELECT goal FROM actions WHERE owner=? ORDER BY seq')
      .all(owner)
      .map((r) => r.goal)
  }
  function learn({ goal, id, program, evidence, publish }) {
    snapshot = undefined
    const body = encode(program)
    check(Buffer.byteLength(body) <= 65536, 'LIMIT', 'Skill exceeds 64 KiB')
    db.prepare(
      `INSERT INTO skills VALUES(?,?,?,?,?,?)
      ON CONFLICT(owner,id) DO UPDATE SET evidence=max(evidence,excluded.evidence), shared=excluded.shared`,
    ).run(owner, id, goal, body, evidence, Number(share && publish))
    check(
      db.prepare('SELECT count(*) AS n FROM skills WHERE owner=?').get(owner).n <= 128,
      'LIMIT',
      'Project skill capacity reached',
    )
    record(goal)
  }
  function blocked(id) {
    return db.prepare('SELECT vote FROM preferences WHERE owner=? AND id=?').get(owner, id)?.vote === -1
  }
  function vote(id, accepted) {
    snapshot = undefined
    db.prepare('INSERT OR REPLACE INTO preferences VALUES (?,?,?)').run(owner, id, accepted ? 1 : -1)
    if (!accepted) db.prepare('UPDATE skills SET shared=0 WHERE owner=? AND id=?').run(owner, id)
  }
  return { atomic, catalog, record, history, learn, vote, blocked, close: () => db.close() }
}
