# Escalation 001

## What was being implemented

The empty-input guard for `mean` and `max`, per j001's verdict.

## What stopped it

The verdict says "fail loudly" without saying whether that means throwing or returning a sentinel.
Both reviewers agreed the code is correct for whichever is chosen, and disagreed on which to choose.

## What was already checked

- No caller in the repository currently branches on the return value of either function.
- Both options pass the existing tests.

## Question

Should `mean([])` and `max([])` throw a `RangeError`, or return `null`, given that no current caller
inspects the return value and the choice is therefore about future callers rather than existing ones?
