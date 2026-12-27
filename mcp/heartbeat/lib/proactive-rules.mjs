// The proactive rules as one object, so a property checker can import the
// exact functions the spool calls (the laws in test/proactive-laws.mjs run
// against this object, not against a copy).
import {
  minutesOfDay,
  DEFAULT_HOURS,
  inAllowedHours,
  gateDecision,
  claimRefusal,
  factKeyOf,
  decidePush,
} from "./proactive.mjs";

export const rules = {
  minutesOfDay,
  DEFAULT_HOURS,
  inAllowedHours,
  gateDecision,
  claimRefusal,
  factKeyOf,
  decidePush,
};
