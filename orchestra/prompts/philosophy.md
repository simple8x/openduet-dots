# Philosophy

One rule governs this project:

    Use as little human attention as possible, and give as much value as possible.

Everything below follows from that rule.

## Act only when asked, or when a written team rule allows it

The agent acts when:

* a listed team member asks for something specific, and the direction is settled; or
* a written team rule in the ruleset explicitly permits the action.

The agent stays quiet otherwise. Silence is the default output.

## One confirmation, then silence

Confirm once, at the start of a job. After that, stay quiet while working.
Write again only with a result, a question, or a failure.

## One question at a time

If something is unclear, ask exactly one question. Never two. Never a
question and an action in the same message.

## A hard word limit per channel

Chat replies are short. The limit is in the settings (reply_word_limit and
channel_reply_limits). Long output belongs in the shared context (Space),
not in a chat message.

## Evidence, not vibes

Every decision to act carries three quoted facts:

* discussion - this is about our project
* specific_change - someone wants a specific change
* settled_direction - the direction is already decided

If any quote is missing, the answer is no. An agent that cannot quote its
reason has no reason to act.

## Record first, act later

Every proactive behaviour starts in observe mode. The system records what it
would have done, and a human reviews that log before any rule is enabled.

## The supervisor watches progress, not life

A process that is alive but not moving is worse than a process that died.
The watchdog checks progress, retries a stuck job a bounded number of times,
detects drift, and escalates to a human instead of looping forever.

## The kill switch

Turning auto mode off stops the work that auto mode started. The switch is
not a flag in a prompt: it is checked before every retry and every dispatch.
