"""Orchestra: an always-on AI orchestration core.

Two levels: one long lived router that talks to people and dispatches work,
and one isolated worker per task.  See docs/DESIGN.md for the principles and
docs/ADMISSION-POLICY.md for the "when not to act" policy.
"""

__version__ = "0.1.0"
