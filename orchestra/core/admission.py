"""Two stage admission control.

Stage 1 is a fast table.  It sorts every incoming message by sender (listed
or not) and address (the agent is mentioned or not).  No model call, no cost.

Stage 2 is the judgement.  Only the surviving candidates reach a model, and
the answer must carry three quoted facts before anything may start:

    discussion        - this is about our project
    specific_change  - someone wants a specific change
    settled_direction - the direction is already decided

Without all three quotes the decision is not "accept".  It is "ignore" or
"defer", and nothing happens.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from .models import AdmissionContext, Decision
from .store import Engine

QUOTE_FACTORS = ("discussion", "specific_change", "settled_direction")


class Admission:
    def __init__(self, engine: Engine, model: Any):
        self.engine = engine
        self.model = model

    # ------------------------------------------------------------ stage one
    def stage1_fast_table(self, event: Dict[str, Any], rules: List[Dict[str, Any]]) -> Dict[str, Any]:
        """Cheap classification of a single message."""
        if not event.get("author_listed"):
            rule = self._rule(rules, event, {"author_listed": 0}, ignore=True)
            return {
                "class": "ignore",
                "reason": "Sender is not on the team list.",
                "rule": rule,
            }
        if event.get("mentions_agent"):
            rule = self._rule(rules, event, {"author_listed": 1, "mentions_agent": 1})
            return {
                "class": "candidate",
                "reason": "Listed author, agent mentioned explicitly.",
                "rule": rule,
            }
        rule = self._rule(rules, event, {"author_listed": 1})
        return {
            "class": "candidate",
            "reason": "Listed author, agent not mentioned: inferred candidate.",
            "rule": rule,
        }

    def _rule(
        self,
        rules: List[Dict[str, Any]],
        event: Dict[str, Any],
        cond: Dict[str, int],
        ignore: bool = False,
    ) -> Optional[Dict[str, Any]]:
        for rule in rules:
            if not rule.get("enabled"):
                continue
            if bool(rule.get("is_ignore")) != ignore:
                continue
            table = rule.get("fast_table", {})
            ok = True
            for key, expected in cond.items():
                table_value = table.get(key)
                if table_value is None:
                    continue
                actual = event.get(key)
                if key == "mentions_agent":
                    if bool(actual) != bool(table_value):
                        ok = False
                elif actual != table_value:
                    ok = False
            if ok:
                return rule
        return None

    # ------------------------------------------------------------ stage two
    def stage2_judge(
        self,
        event: Dict[str, Any],
        thread: Dict[str, Any],
        history: List[Dict[str, Any]],
        rules: List[Dict[str, Any]],
        mode: str = "observe",
    ) -> Decision:
        ctx = AdmissionContext(
            event=event,
            thread=thread,
            history=history,
            rules=rules,
            mode=mode,
        )
        decision = self.model.admit(ctx)
        return self.validate(decision, event)

    def validate(self, decision: Decision, event: Dict[str, Any]) -> Decision:
        """A decision to act must carry three quoted facts, and the quotes must
        really come from the source."""
        if decision.action != "accept":
            return decision
        quotes = decision.quotes or {}
        missing = [f for f in QUOTE_FACTORS if not quotes.get(f)]
        if missing:
            return Decision(
                action="ignore",
                reason="Evidence missing: " + ", ".join(missing),
                quotes=quotes,
                rules_applied=decision.rules_applied,
            )
        body = event.get("body", "")
        for factor in ("specific_change", "settled_direction"):
            quote = quotes.get(factor, "")
            if quote and quote not in body:
                return Decision(
                    action="ignore",
                    reason="Quoted evidence does not appear in the source message.",
                    quotes=quotes,
                    rules_applied=decision.rules_applied,
                )
        return decision
