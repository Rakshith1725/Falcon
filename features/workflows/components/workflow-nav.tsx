"use client"

import { useState, useTransition } from "react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { PlusIcon, WorkflowIcon } from "lucide-react"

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
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarSeparator,
  useSidebar,
} from "@/components/ui/sidebar"
import { generateSlug } from "@/features/workflows/lib/generate-slug"
import type { Workflow } from "@/lib/db/schema"

interface WorkflowNavProps {
  workflows: Workflow[]
  onCreateWorkflow: (name: string) => Promise<void>
}

function WorkflowNameDialog({
  isPending,
  onCreateWorkflow,
  trigger,
}: {
  isPending: boolean
  onCreateWorkflow: (name: string) => Promise<void>
  trigger: React.ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [workflowName, setWorkflowName] = useState(() => generateSlug())
  const [error, setError] = useState("")

  const handleCreateWorkflow = () => {
    const trimmedName = workflowName.trim()

    if (!trimmedName) {
      setError("Workflow name is required.")
      return
    }

    startTransition(async () => {
      await onCreateWorkflow(trimmedName)
      setOpen(false)
    })
  }

  const [pending, startTransition] = useTransition()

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
      <DialogTrigger asChild>{trigger}</DialogTrigger>

      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Create workflow</DialogTitle>
          <DialogDescription>
            Choose a name for this workflow.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-2">
          <label htmlFor="workflow-nav-name" className="text-sm font-medium">
            Workflow name
          </label>
          <Input
            id="workflow-nav-name"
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
            disabled={pending || isPending}
          >
            Cancel
          </Button>
          <Button
            type="button"
            onClick={handleCreateWorkflow}
            disabled={pending || isPending}
          >
            {pending || isPending ? "Creating..." : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function WorkflowNav({ workflows, onCreateWorkflow }: WorkflowNavProps) {
  const { state } = useSidebar()
  const pathname = usePathname()
  const [isPending, startTransition] = useTransition()

  const workflowItems = workflows.map((workflow) => (
    <SidebarMenuItem key={workflow.id}>
      <SidebarMenuButton
        asChild
        isActive={pathname === `/workflows/${workflow.id}`}
      >
        <Link href={`/workflows/${workflow.id}`}>
          <span>{workflow.name}</span>
        </Link>
      </SidebarMenuButton>
    </SidebarMenuItem>
  ))

  if (state === "collapsed") {
    return (
      <SidebarGroup>
        <SidebarGroupContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <Popover>
                <PopoverTrigger asChild>
                  <SidebarMenuButton tooltip="Workflows">
                    <WorkflowIcon />
                    <span>Workflows</span>
                  </SidebarMenuButton>
                </PopoverTrigger>
                <PopoverContent side="right" align="start" className="p-1">
                  <SidebarMenu>
                    <SidebarMenuItem>
                      <WorkflowNameDialog
                        isPending={isPending}
                        onCreateWorkflow={onCreateWorkflow}
                        trigger={
                          <SidebarMenuButton disabled={isPending}>
                            <PlusIcon />
                            <span>New workflow</span>
                          </SidebarMenuButton>
                        }
                      />
                    </SidebarMenuItem>
                  </SidebarMenu>
                  <SidebarSeparator className="mx-0" />
                  <SidebarMenu className="gap-y-0.5">{workflowItems}</SidebarMenu>
                </PopoverContent>
              </Popover>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
    )
  }

  return (
    <SidebarGroup>
      <SidebarGroupLabel>Workflows</SidebarGroupLabel>
      <WorkflowNameDialog
        isPending={isPending}
        onCreateWorkflow={onCreateWorkflow}
        trigger={
          <SidebarGroupAction title="New workflow" disabled={isPending}>
            <PlusIcon />
            <span className="sr-only">New workflow</span>
          </SidebarGroupAction>
        }
      />
      <SidebarGroupContent>
        <SidebarMenu className="gap-y-0.5">{workflowItems}</SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}
