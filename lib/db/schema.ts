import type { Edge } from "@xyflow/react"
import { integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core"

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
