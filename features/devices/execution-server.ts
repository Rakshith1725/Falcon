import { sql } from "@/lib/db"
import { executionStore } from "./execution"

export const executions = executionStore((statement, params) =>
  sql.query(statement, params)
)
