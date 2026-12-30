import { randomUUID } from 'node:crypto';
import { RuntimeError } from './contracts.mjs';

const invalid = message => new RuntimeError('INVALID_ARGUMENT', message);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const clean = value => typeof value === 'string' && value.length > 0 && value === value.trim()
  && !/[\x00-\x1f\x7f]/.test(value) && value.isWellFormed();

// Use the caller's trusted scope. No registration, execution or permission is implied.
export function taskGraph(db, { realmId, logicalProjectId } = {}) {
  if (!clean(realmId) || !clean(logicalProjectId)) throw invalid('Invalid task scope.');
  const scope = { realm: realmId, project: logicalProjectId };
  db.exec(`
    CREATE TABLE IF NOT EXISTS graph_tasks (
      realm TEXT NOT NULL, project TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL,
      PRIMARY KEY (realm, project, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS graph_edges (
      realm TEXT NOT NULL, project TEXT NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('parent', 'predecessor', 'derived')),
      PRIMARY KEY (realm, project, source, target, kind),
      CHECK (source <> target),
      FOREIGN KEY (realm, project, source) REFERENCES graph_tasks(realm, project, id),
      FOREIGN KEY (realm, project, target) REFERENCES graph_tasks(realm, project, id)
    ) STRICT;
  `);
  const insert = db.prepare('INSERT INTO graph_tasks VALUES (:realm, :project, :id, :title)');
  // All kinds point from parent, prerequisite or original to dependent. Check
  // reachability in the write statement so competing links cannot race the check.
  const connect = db.prepare(`
    WITH RECURSIVE reachable(id) AS (
      VALUES (:target)
      UNION
      SELECT e.target FROM graph_edges e JOIN reachable r ON e.source = r.id
      WHERE e.realm = :realm AND e.project = :project
    )
    INSERT INTO graph_edges
    SELECT :realm, :project, :source, :target, :kind
    WHERE (SELECT count(*) FROM graph_tasks
           WHERE realm = :realm AND project = :project AND id IN (:source, :target)) = 2
      AND NOT EXISTS (SELECT 1 FROM reachable WHERE id = :source)
    ON CONFLICT DO NOTHING
  `);
  const exists = db.prepare(`SELECT 1 FROM graph_edges WHERE realm = :realm AND project = :project
    AND source = :source AND target = :target AND kind = :kind`);
  // Read both tables from the same snapshot, including inside an outer transaction.
  const snapshot = db.prepare(`
    SELECT 0 AS edge, rowid AS position, id, title, NULL AS source, NULL AS target, NULL AS kind
      FROM graph_tasks WHERE realm = :realm AND project = :project
    UNION ALL
    SELECT 1, rowid, NULL, NULL, source, target, kind
      FROM graph_edges WHERE realm = :realm AND project = :project
    ORDER BY edge, position
  `);

  function createTask(title) {
    if (!clean(title)) throw invalid('Invalid task title.');
    const id = randomUUID();
    insert.run({ ...scope, id, title });
    return { taskId: id, title };
  }

  function link(from, to, kind) {
    if (![from, to].every(id => typeof id === 'string' && uuid.test(id)) ||
        !['parent', 'predecessor', 'derived'].includes(kind)) throw invalid('Invalid task link.');
    const params = { ...scope, source: from, target: to, kind };
    if (!connect.run(params).changes && !exists.get(params)) {
      throw invalid('Both tasks must belong to this project and the link must not create a cycle.');
    }
    return { from, to, kind };
  }

  function list() {
    const tasks = [], edges = [];
    for (const row of snapshot.iterate(scope)) {
      if (row.edge) edges.push({ from: row.source, to: row.target, kind: row.kind });
      else tasks.push({ taskId: row.id, title: row.title });
    }
    return { tasks, edges };
  }
  return Object.freeze({ createTask, link, list });
}
