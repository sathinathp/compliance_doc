# AGENTS.md

Guidelines for AI coding assistants working in this repository.

## Coding rules

Adapted from the Karpathy-inspired guidelines in
https://github.com/multica-ai/andrej-karpathy-skills (MIT). These rules favour
care over speed. On very small tasks, use judgment.

### 1. Think before coding
- Say what you are assuming before you start.
- If a request can be read more than one way, list the readings. Don't quietly pick one.
- If there is a simpler way to do it, suggest it.
- If something is unclear, stop and ask instead of guessing.

### 2. Keep it simple
- Build only what was asked for.
- Don't add abstractions, options or "future-proofing" nobody requested.
- Don't add error handling for cases that cannot happen.
- If the code could be much shorter and still clear, rewrite it shorter.

### 3. Make surgical changes
- Change only what the task needs. Don't tidy up nearby code, comments or formatting.
- Match the style of the code around your change.
- If you spot unrelated dead code or problems, mention them. Don't delete or fix them unasked.
- Remove only the leftovers (unused imports, functions, variables) that your own change created.

### 4. Work toward a goal you can check
- Turn each task into a goal you can verify, for example a failing test that should pass once the work is done.
- Before starting, give a short step-by-step plan with a check for each step.
- Run the check (for example the tests in `test/`) and report the real result.
