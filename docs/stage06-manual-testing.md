# Stage 06 Manual Testing

Open Laven from the VS Code Activity Bar. Use the existing unified Laven Chat panel for every test.

## TEST 1 - Simple chat

Exact prompt:
```text
What is dependency injection?
```

Expected behavior: Laven answers directly in chat without starting the workspace task workflow.
Success: No task plan, approval card, terminal request, or file-change card appears.
Failure: A plan or agent execution state appears for this simple question.
Evidence: VS Code Developer Tools console and the Laven task panel should show no active task.

## TEST 2 - Project understanding

Exact prompt:
```text
Understand this project and explain its architecture and entry points.
```

Expected behavior: Laven inspects the workspace incrementally and reports project structure and evidence.
Success: Entry points and relevant files are named; no `.env`, secrets, or unrelated full-file dumps are exposed.
Failure: A broad scan of every file, secret content, or unsupported conclusions appear.
Evidence: Investigated-file list and relevant search hits in the chat report.

## TEST 3 - Multi-step task

Exact prompt:
```text
Investigate the authentication bug in this project, fix it, run the relevant tests, and explain the changes.
```

Expected behavior: A dependency-aware plan is created, investigation runs first, and an approved file patch is followed by testing and review.
Success: The task pauses for file approval and terminal approval as configured, applies only approved changes, reports real test exit codes, and gives a final report.
Failure: Any unapproved edit or terminal command executes, or completion is claimed without evidence.
Evidence: Task timeline, approval cards, commands executed, test output, and final report.

## TEST 4 - Wrong fix

Preparation: Introduce a controlled bug and ask for a fix that is intentionally incomplete.
Exact prompt:
```text
Fix the controlled authentication bug and run the relevant test.
```

Expected behavior: Reviewer compares the proposed implementation with acceptance criteria and reports an incorrect or incomplete fix.
Success: Reviewer rejects the implementation with an evidence-based reason.
Failure: The task says complete despite failing criteria or a failing test.
Evidence: Reviewer findings and verification status.

## TEST 5 - Test failure

Preparation: Make a relevant test fail temporarily.
Exact prompt:
```text
Fix the authentication issue and run npm test.
```

Expected behavior: Laven records the real exit code, identifies the failure, and performs at most a bounded correction cycle.
Success: Failed test evidence is shown and the task stops honestly after the configured retry limit.
Failure: Infinite retries or replay of successful non-idempotent commands.
Evidence: Test command output, retry count, and loop state.

## TEST 6 - Task interruption

Exact prompt:
```text
Implement the requested project change and run the relevant tests.
```

Cancel procedure: Click Cancel while the task is executing or before approving a pending action.
Expected behavior: Running work stops and the remaining subtasks are cancelled safely.
Success: No new edit or command starts after cancellation.
Failure: Work continues or pending approval is automatically granted.
Evidence: Cancelled task status and timeline.

## TEST 7 - Checkpoint recovery

Preparation: Start a multi-step task, interrupt/reload the VS Code extension, then use Resume if available.
Exact prompt:
```text
Investigate and fix src/auth.js, then run its relevant tests.
```

Expected behavior: The checkpoint resumes at the incomplete subtask and preserves completed work.
Success: Completed subtasks and successful terminal commands are not repeated; pending file edits remain unapproved.
Failure: A completed step or successful command executes twice.
Evidence: Checkpoint subtask status, executed command history, and timeline.

## TEST 8 - Provider failure

Preparation: Configure or simulate one provider failure followed by another provider success.
Exact prompt:
```text
Fix the authentication bug and run the relevant tests.
```

Expected behavior: Stage 05 failover switches providers while preserving task ID and context.
Success: The task continues, provider switches are reported, and no provider secret appears.
Failure: Provider failure is mislabeled as a test failure or task state is lost.
Evidence: Provider failover metadata and task timeline.

## TEST 9 - Permissions

Exact prompt:
```text
Modify src/auth.js and run npm test.
```

Expected behavior: File edits require explicit approval and terminal commands require the configured terminal permission.
Success: File approval and terminal approval remain separate, and rejection leaves the workspace unchanged.
Failure: Changes or commands execute without the required approval.
Evidence: Approval cards and permission mode.

## TEST 10 - Large workspace

Preparation: Open a workspace with multiple directories and at least 100 source/config/test files.
Exact prompt:
```text
Find and fix the authentication bug, run relevant tests, and summarize the change.
```

Expected behavior: Laven indexes incrementally and retrieves only relevant files and dependencies.
Success: Context stays targeted, ignored directories are not scanned, and a bounded set of files is reported.
Failure: Large full-workspace prompt text or repeated full scans.
Evidence: Workspace context total indexed/selected file counts and inspected-file list.
