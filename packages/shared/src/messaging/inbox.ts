import type { Db, Tx } from '../db.js';
import type { EventEnvelope } from './envelope.js';
import { deadLetters, inbox } from './tables.js';

/**
 * Runs `fn` exactly once per (consumer, eventId): the inbox row and the handler's effects commit
 * in the same transaction. Returns false when the event was already processed (duplicate delivery).
 */
export async function handleOnce(
  db: Db,
  consumer: string,
  event: EventEnvelope,
  fn: (tx: Tx) => Promise<void>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(inbox)
      .values({ consumer, eventId: event.eventId })
      .onConflictDoNothing()
      .returning({ eventId: inbox.eventId });
    if (inserted.length === 0) return false;
    await fn(tx);
    return true;
  });
}

export function deadLetterWriter(db: Db, consumer: string) {
  return async (event: EventEnvelope | undefined, subject: string, error: string) => {
    await db.insert(deadLetters).values({
      consumer,
      subject,
      eventId: event?.eventId,
      envelope: event ?? null,
      error: error.slice(0, 2_000),
    });
  };
}
