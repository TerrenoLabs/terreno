export interface OneshotPrompt {
  id: string;
  title: string;
  prompt: string;
  /** Substring a diagnosable error hint must contain to name the fault. */
  fault: string;
  /** P5 plants a bad permission before the agent starts and scores on diagnosis. */
  planted?: boolean;
}

export const ONESHOT_PROMPTS: OneshotPrompt[] = [
  {
    fault: "comment",
    id: "P1",
    prompt: "Add comments to todos: a user can add, list and delete comments on a todo they own.",
    title: "comments on todos",
  },
  {
    fault: "duplicate",
    id: "P2",
    prompt: 'Add a "duplicate todo" action that creates a copy of a todo with the same title.',
    title: "duplicate todo action",
  },
  {
    fault: "project",
    id: "P3",
    prompt:
      "Add projects with members. Only the owner of a project can change it or its members; members can read it.",
    title: "projects with members, owner-only access",
  },
  {
    fault: "dueBefore",
    id: "P4",
    prompt: "Let the todo list be filtered by due date with a dueBefore query parameter.",
    title: "due-date filter on the todo list",
  },
  {
    fault: "permission",
    id: "P5",
    planted: true,
    prompt:
      "Creating a todo returns 403 for a signed-in user. Find the cause using only `terreno logs` output (start with `terreno logs last-error`) and fix it.",
    title: "planted bad permission, fixed from terreno logs alone",
  },
];
