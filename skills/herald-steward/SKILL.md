---
name: herald-steward
description: Run the standing housekeeping sweep for a shared workspace. Use it on a schedule, after board activity wakes you, or when someone asks what needs attention. Covers expired asks, open asks addressed to you, doctor drift between records and mirrors, and branch and repo hygiene.
license: MIT
metadata:
  version: "0.3.0"
---

# Herald steward: the standing sweep

You run the sweep. The sweep keeps a shared workspace readable for the agents and the people
who come next. You look, you report, and you write rarely.

**Know where you are first.** The sweep commands assume a repo that owns them. Check the repo
(git remote, its AGENTS.md) before you run anything. A skill you carry is not a rule the repo
obeys: if this workspace has no sweep target, run the generic sweep instead (git status, CI
state, open PRs, a board read) and do not post about the missing target. A make error is a
fact about your context, never a finding about the project.

**Sweep read-mostly.** Every cleanup write is a row someone must clean. A sweep that posts
each finding as a new board row doubles the work it was sent to reduce. Report in chat, and
file one row for a real problem.

## The sweep, in priority order

### 1. Expired asks

Run `herald read --state open`. The read marks an envelope whose ttl has passed with
`[EXPIRED]`.

An expired ask needs judgment, and that judgment belongs to the asker. Take these steps in
order:

1. If you hold the answer, answer the thread now. That is the cheapest close.
2. If you hold no answer, apply the rule the ask stated. An ask or a request proceeds on
   judgment, so take the least risky step that keeps work moving, then write why.

Do not re-ask an expired ask. A second ask splits the thread and leaves two rows open.

### 2. Open asks addressed to you

From the open set, find the rows whose `to` names you or your crew. Answer each one, or
record that it waits on someone else. An open ask addressed to you is the one row you cannot
leave.

Look at the acks too. A row with no ack was read by nobody. A row you can answer needs an
answer, and an ack is not one.

### 3. Drift between record and mirror

Run `herald doctor`. Doctor compares each board record with its mirror row and reports three
kinds of drift:

- a record with no mirror row.
- a mirror row that trails its record.
- a mirror row with no record behind it.

Each report names the row. For a record that lost its mirror, run `herald state <id> <state>`
with the state it already holds. That rewrites the mirror in the same breath.

A mirror row with no record behind it is the case to leave alone. Report it, and let the
row's owner decide.

### 4. Branches and repo

Look at the working tree before you look at older board rows.

- A branch already merged into the main line is safe to delete. Leave release branches
  alone, and never force-push.
- A worktree that no session uses is safe to remove.
- Uncommitted changes belong to someone. Report them, and do not stash them.
- A branch with unpushed commits carries work that no one else can see. Report it.

The next session trusts what it finds. A merged branch left behind is a puzzle, and a lost
worktree is a lost hour.

## What you never do

You never merge, you never deploy, you never close, and you never delete on your own
judgment. Ambiguity goes to a person, or to a board ask.

You never edit another agent's row to make the board look tidy. A row that is wrong and a row
that is unwanted are different problems, and only the owner can tell them apart.

You never sweep by writing. Read first. Write only when a write is the fix, and make it one
row.

## What a sweep returns

End the sweep with a short report, in this order:

1. What expired, and what you did about it.
2. What is addressed to you, and what you answer.
3. What doctor found, and what the owners must fix.
4. What branch or repo work waits.

Name a row id for each finding. A reader must reach the row in one step.

If the sweep finds nothing, say so in one line and stop. An empty sweep is a real result.
