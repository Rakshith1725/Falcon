import type { Edge } from "@xyflow/react"
import { sql } from "drizzle-orm"
import { boolean, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core"

import type { StepNodeType } from "@/features/workflows/nodes/node-registry"

// Canonical, server-readable snapshot of the flow. Mirrors React Flow's own
// shape 1:1 so a future executor can read it without remapping. Persisted by the
// Run action; the live editing copy still lives in the Liveblocks room.
export type WorkflowGraph = { nodes: StepNodeType[]; edges: Edge[] }

export const workflows = pgTable("workflows", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
  graph: jsonb("graph").$type<WorkflowGraph>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
})

export type Workflow = typeof workflows.$inferSelect

export const devicePairings = pgTable("device_pairings", {
  userId: text("user_id").notNull(),
  orgId: text("org_id").notNull(),
  orgLabel: text("org_label").notNull(),
  name: text("name").notNull(),
  selector: text("selector").notNull().unique(),
  codeHash: text("code_hash").notNull(),
  attempts: integer("attempts").notNull().default(0),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, t => [primaryKey({ columns: [t.userId, t.orgId] })])

export const devices = pgTable("devices", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull(),
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
  tokenHash: text("token_hash").unique(),
  credentialExpiresAt: timestamp("credential_expires_at", { withTimezone: true }),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
})

export const pairingLimits = pgTable("device_pairing_limits", {
  bucket: text("bucket").primaryKey(),
  resetsAt: timestamp("resets_at", { withTimezone: true }).notNull(),
  attempts: integer("attempts").notNull(),
})

export const deviceExecution = pgTable("device_execution", {
  deviceId: uuid("device_id").primaryKey().references(() => devices.id),
  sessionId: uuid("session_id").notNull(),
  seenAt: timestamp("seen_at", { withTimezone: true }).notNull(),
  runId: uuid("run_id").unique(),
  deadline: timestamp("deadline", { withTimezone: true }),
  stepId: text("step_id"),
  claimId: uuid("claim_id"),
  waitId: text("wait_id"),
  command: jsonb("command"),
  result: jsonb("result"),
  state: text("state").notNull().default("idle"),
})

// A live connection can disappear while the outcome still needs review.
export const deviceRuns = pgTable("device_runs", {
  id: uuid("id").primaryKey(),
  deviceId: uuid("device_id").notNull().references(() => devices.id),
  workflowId: uuid("workflow_id").notNull(),
  sessionId: uuid("session_id").notNull(),
  state: text("state").notNull(),
  reviewRequired: boolean("review_required").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  deadline: timestamp("deadline", { withTimezone: true }).notNull(),
  stepId: text("step_id"),
  operationId: uuid("operation_id"),
  claimId: uuid("claim_id"),
  waitId: text("wait_id"),
  command: jsonb("command"),
  receipts: jsonb("receipts").notNull().default({}),
}, t => [
  uniqueIndex("device_runs_busy").on(t.deviceId).where(
    sql`state IN ('reserved','queued','claimed','answered','cancelling') OR review_required`
  ),
])
