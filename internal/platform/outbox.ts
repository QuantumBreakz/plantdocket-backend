import type pg from "pg";

/**
 * Transactional outbox write (F09 producer side). Call inside the transaction that
 * commits the business change. `seq` comes from a counter row in the same
 * transaction, so a rollback never leaves a gap (F09-A07).
 */
export type EventActor = { type: "employee" | "operator" | "service"; id: string | null; requestId?: string };

export async function emitEvent(
  tx: pg.ClientBase,
  stream: string,
  actor: EventActor,
  action: string,
  entity: Record<string, unknown>,
  workspaceId: string | null = null,
  decision = "allowed",
): Promise<void> {
  const {
    rows: [c],
  } = await tx.query<{ last_seq: string }>("UPDATE outbox_counter SET last_seq = last_seq + 1 WHERE stream = $1 RETURNING last_seq", [stream]);
  if (!c) throw new Error(`outbox stream ${stream} is not provisioned`);
  await tx.query(
    `INSERT INTO outbox (seq, workspace_id, actor_type, actor_id, action, decision, request_id, entity)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [c.last_seq, workspaceId, actor.type, actor.id, action, decision, actor.requestId ?? null, entity],
  );
}
