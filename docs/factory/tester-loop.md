# The tester loop

A green suite proves that the tests passed, not that a wrong change would fail them. The
tester loop adds one more expert, the **Tester**, whose job is to find the wrong changes the
suite still lets through and to prove each one. It runs in two places with the same rules:

- **In the factory,** the Tester reviews the exact head the Reviewer reviews. It is read-only
  and returns evidence-backed findings that feed the review.
- **Locally,** a developer or an agent runs Tester passes against one head, fixes what they
  find, and repeats until that head survives three clean passes.

The method is the same for any repository, language or forge. Project facts (test commands,
config variables, protected paths) come from that repository's `AGENTS.md` and `factory.yaml`.

## A pass

A pass is one fresh, read-only Tester on one exact commit. "Fresh" means it carries no
conclusions from earlier passes except the ledger described below. "Read-only" means
experiments run in a scratch copy that the pass deletes afterwards.

For every behaviour the change touches, the Tester writes the mutant it would ship. Then it
runs the mutant against the suite, or names the test that should kill it.

| Check | What a surviving mutant looks like |
|---|---|
| Stated rules | A doc comment or spec promises a rule ("never reads X", "fails when Y", "returns a copy"), and breaking the rule leaves the suite green. |
| Boolean guards | `A && B` loses an operand, `&&` becomes `\|\|`, a comparison flips `>` and `>=`. Execute the truth table of every changed guard; don't just read it. |
| Exact effects | Assertions match a substring of a command, call log or message, so a wrong flag, target or argument still passes. Assert the exact argv and the exact body. |
| Optional reads | A guard that only skips a read (an API call, a file, a lookup) can be removed silently. Count the reads with a spy. |
| Failure windows | A crash between two writes, or a write that landed while the client still failed. Inject both orders, rerun, and check that the result converges and nothing is duplicated. |
| Configuration | Labels, identities, flags and variables that are set, unset, empty, or custom. A variable that silently falls back to a default is a finding when the fallback is wrong. |
| Injection seams | Code that accepts injected `env`, `argv`, clocks or clients but still reads the process somewhere. Run the suite under a hostile shell, another time zone, with concurrency, and twice in a row. |
| Mock fidelity | Fakes that ignore arguments, exit codes or ordering, or are more lenient than the real system. A reference fake must be at least as strict as every real host it stands for. |

A mutant that cannot change observable behaviour is equivalent. Record it with the reason and
move on.

## Evidence bar

A finding names:

- the behaviour (`file:line`);
- the mutant or failure sequence;
- what the suite does today, and the test that would kill the mutant;
- why the difference is observable: what a user, an operator or the next workflow step would see.

"Coverage is low" is not a finding. Style in tests is not a finding unless it can hide a
behaviour change.

## The ledger

Between passes, keep a short ledger of findings that were **rejected** (with the evidence) and
**parked** (with the decision they wait on). Each new pass gets the ledger and does not re-raise
those items unless the code made them wrong again. Everything else a pass finds is new.

## Local loop

1. Pin the head: `git rev-parse HEAD`.
2. Run three Tester passes on that head. Run them in parallel if you like, but each one fresh,
   and each with a different emphasis: behaviour equivalence, mutants in the changed code,
   and fakes plus hermeticity.
3. Triage every finding: **fix** it, **reject** it with evidence, or **park** it for a decision.
   A finding that comes back after two fixes is not converging; park it.
4. Fix each finding in a small commit, ideally one test or one behaviour per finding. Run the
   repository's gate before committing.
5. A new commit is a new head. The clean-pass count restarts, so go back to step 1.
6. Stop when one head gets three clean passes, or when only parked findings remain.

Keep the change's description true at every head. A reviewer reading it gets the claims the
code is checked against, so a stale description is a finding too.

## In the factory

The Tester is one of the expert lenses (`.opencode/agents/daily/tester.md`, briefed by
`.opencode/skills/daily-review/references/tester.md`). It runs with the same permissions as the
other lenses: read, shell in a scratch copy, no writes to the forge, no network. Treat the
Reviewer as fallible as well: when a later Tester pass finds a gap the Reviewer approved, fix it
and record the fix in the change's description.
