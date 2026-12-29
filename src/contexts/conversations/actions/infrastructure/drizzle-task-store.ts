import { and, asc, desc, eq, sql, type SQL } from "drizzle-orm";
import { db } from "@/platform/db/client";
import { messages, notes, people, conversations, tasks, users } from "@/platform/db/schema";
import type { NoteScope, TaskRow, TaskStore } from "../application/tasks-ports";

const assignee = users;

const columns = {
  id: tasks.id,
  conversationId: tasks.conversationId,
  personId: tasks.personId,
  personName: sql<string | null>`coalesce(${people.fullName}, ${people.firstName}, ${people.email})`,
  personLifecycle: people.lifecycle,
  // The same pick as `activeThreadOfPerson`: the conversation's active channel first.
  threadId: sql<string | null>`(
    select c.id from threads c join conversations r on r.id = c.conversation_id and r.organization_id = c.organization_id
    where r.person_id = ${tasks.personId} and r.organization_id = ${tasks.organizationId}
    order by (c.channel = r.active_channel) desc nulls last, c.updated_at desc, c.id limit 1)`,
  name: tasks.name,
  description: tasks.description,
  isCompleted: tasks.isCompleted,
  dueAt: tasks.dueAt,
  createdBy: tasks.createdBy,
  assigneeId: tasks.assignedTo,
  assigneeName: assignee.name,
  completedAt: tasks.completedAt,
  createdAt: tasks.createdAt,
};

/**
 * A conversation scope matches that conversation's rows; a person scope matches the person's rows that `personNotes` lists.
 */
const noteScopeWhere = (scope: NoteScope) =>
  scope.conversationId !== undefined ? eq(notes.conversationId, scope.conversationId) : eq(notes.personId, scope.personId);

function select(organizationId: string, where: SQL | undefined) {
  return db
    .select(columns)
    .from(tasks)
    .innerJoin(people, and(eq(people.id, tasks.personId), eq(people.organizationId, tasks.organizationId)))
    .leftJoin(assignee, eq(assignee.id, tasks.assignedTo))
    .where(and(eq(tasks.organizationId, organizationId), where));
}

export const drizzleTaskStore: TaskStore = {
  async list(organizationId, filter) {
    const where = and(
      filter.state === "open" ? eq(tasks.isCompleted, false) : filter.state === "completed" ? eq(tasks.isCompleted, true) : undefined,
      filter.assigneeId ? eq(tasks.assignedTo, filter.assigneeId) : undefined,
      filter.conversationId ? eq(tasks.conversationId, filter.conversationId) : undefined,
      filter.personId ? eq(tasks.personId, filter.personId) : undefined,
    );
    const rows: TaskRow[] = await select(organizationId, where)
      .orderBy(asc(tasks.isCompleted), sql`${tasks.dueAt} asc nulls last`, asc(tasks.createdAt), asc(tasks.id))
      .limit(filter.limit);
    return rows;
  },

  async conversationExists(organizationId, conversationId) {
    const [row] = await db.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.id, conversationId), eq(conversations.organizationId, organizationId)));
    return Boolean(row);
  },

  async personExists(organizationId, personId) {
    const [row] = await db.select({ id: people.id }).from(people).where(and(eq(people.id, personId), eq(people.organizationId, organizationId)));
    return Boolean(row);
  },

  async get(organizationId, taskId) {
    const [row] = await select(organizationId, eq(tasks.id, taskId));
    return row ?? null;
  },

  async create(input) {
    const { scope } = input;
    const [owner] =
      scope.conversationId !== undefined
        ? await db
            .select({ conversationId: conversations.id, personId: conversations.personId })
            .from(conversations)
            .where(and(eq(conversations.id, scope.conversationId), eq(conversations.organizationId, input.organizationId)))
        : await db
            .select({ conversationId: sql<string | null>`null::uuid`, personId: people.id })
            .from(people)
            .where(and(eq(people.id, scope.personId), eq(people.organizationId, input.organizationId)));
    if (!owner) return null;
    const [row] = await db
      .insert(tasks)
      .values({
        organizationId: input.organizationId,
        personId: owner.personId,
        conversationId: owner.conversationId,
        name: input.name,
        description: input.description,
        dueAt: input.dueAt,
        assignedTo: input.assigneeId,
        createdBy: input.actorUserId,
      })
      .returning({ id: tasks.id });
    return row;
  },

  async update({ organizationId, taskId, patch }) {
    const set: Partial<typeof tasks.$inferInsert> = { updatedAt: new Date() };
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.description !== undefined) set.description = patch.description;
    if (patch.dueAt !== undefined) set.dueAt = patch.dueAt;
    if (patch.assigneeId !== undefined) set.assignedTo = patch.assigneeId;
    const rows = await db.update(tasks).set(set).where(and(eq(tasks.id, taskId), eq(tasks.organizationId, organizationId))).returning({ id: tasks.id });
    return rows.length > 0;
  },

  async setCompleted({ organizationId, taskId, actorUserId, completed, now }) {
    const rows = await db
      .update(tasks)
      .set({ isCompleted: completed, completedAt: completed ? now : null, completedBy: completed ? actorUserId : null, updatedAt: now })
      .where(and(eq(tasks.id, taskId), eq(tasks.organizationId, organizationId)))
      .returning({ id: tasks.id });
    return rows.length > 0;
  },

  async delete(organizationId, taskId) {
    const rows = await db.delete(tasks).where(and(eq(tasks.id, taskId), eq(tasks.organizationId, organizationId))).returning({ id: tasks.id });
    return rows.length > 0;
  },

  async getNote(organizationId, scope, noteId) {
    const [row] = await db
      .select({ id: notes.id, createdBy: notes.createdBy })
      .from(notes)
      .where(and(eq(notes.id, noteId), eq(notes.organizationId, organizationId), noteScopeWhere(scope)));
    return row ?? null;
  },

  async updateNote({ organizationId, scope, noteId, title, body }) {
    const rows = await db
      .update(notes)
      .set({ title, body, updatedAt: new Date() })
      .where(and(eq(notes.id, noteId), eq(notes.organizationId, organizationId), noteScopeWhere(scope)))
      .returning({ id: notes.id });
    return rows.length > 0;
  },

  async personNotes(organizationId, personId) {
    return db
      .select({ id: notes.id, conversationId: notes.conversationId, title: notes.title, body: notes.body, createdAt: notes.createdAt, authorName: users.name, createdBy: notes.createdBy })
      .from(notes)
      .leftJoin(users, eq(users.id, notes.createdBy))
      .where(
        and(
          eq(notes.organizationId, organizationId),
          eq(notes.personId, personId),
        ),
      )
      .orderBy(desc(notes.createdAt), desc(notes.id));
  },

  async setMessageImportant(organizationId, messageId, important) {
    const rows = await db
      .update(messages)
      .set({ important })
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.organizationId, organizationId),
        ),
      )
      .returning({ id: messages.id });
    return rows.length > 0;
  },
};
