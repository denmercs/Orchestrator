# Engineering principles

Each heading is a name. When Review flags added code, it cites the name.

## smallest diff
Make the smallest change that meets the acceptance criteria. Leave unrelated code as it is.

## delete or reuse first
Prefer deleting code or reusing what exists over adding new code.

## speculative abstraction
No abstraction without a second caller. Inline it until one exists.

## unmeasured subsystem
No new subsystem without an off switch and a measured benefit.

## unproven
Prove it by running it. A change nobody ran is not done.

## check over comment
A deterministic check (a test, a lint rule, a guard) beats a review comment. Add the check.
