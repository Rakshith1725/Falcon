"use client"

import { useState, useTransition } from "react"
import { PlusIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { createWorkflowAction } from "@/features/workflows/actions"
import { generateSlug } from "@/features/workflows/lib/generate-slug"

export function NewWorkflowButton() {
  const [isPending, startTransition] = useTransition()
  const [open, setOpen] = useState(false)
  const [workflowName, setWorkflowName] = useState(() => generateSlug())
  const [error, setError] = useState("")

  const openCreateDialog = () => {
    setWorkflowName(generateSlug())
    setError("")
    setOpen(true)
  }

  const handleCreateWorkflow = () => {
    const trimmedName = workflowName.trim()

    if (!trimmedName) {
      setError("Workflow name is required.")
      return
    }

    startTransition(async () => {
      await createWorkflowAction(trimmedName)
      setOpen(false)
    })
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
        if (!nextOpen) {
          setError("")
        }
      }}
    >
      <DialogTrigger asChild>
        <Button onClick={openCreateDialog} disabled={isPending}>
          <PlusIcon />
          New workflow
        </Button>
      </DialogTrigger>

      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Create workflow</DialogTitle>
          <DialogDescription>
            Choose a name for this workflow.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-2">
          <label htmlFor="workflow-name" className="text-sm font-medium">
            Workflow name
          </label>
          <Input
            id="workflow-name"
            value={workflowName}
            onChange={(event) => {
              setWorkflowName(event.target.value)
              if (error) setError("")
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                handleCreateWorkflow()
              }
            }}
            placeholder={generateSlug()}
            aria-invalid={Boolean(error)}
          />
          {error ? (
            <p className="text-sm text-destructive">{error}</p>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => setOpen(false)}
            disabled={isPending}
          >
            Cancel
          </Button>
          <Button
            type="button"
            onClick={handleCreateWorkflow}
            disabled={isPending}
          >
            {isPending ? "Creating..." : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
