// The proactive rules as one object, so a property checker can import the
// exact functions the spool calls (the laws in test/proactive-laws.mjs run
// against this object, not against a copy).
//
// The laws read this object, never the module it re-exports, so a rule that
// is added, renamed or dropped here has to be answered for there: the laws
// cannot drift from the functions the spool actually calls.
import {
  minutesOfDay,
  DEFAULT_HOURS,
  inAllowedHours,
  gateDecision,
  claimRefusal,
  factKeyOf,
  decidePush,
  stateFingerprint,
  readLastLook,
  recordLook,
  lookOnce,
  checkProposal,
  markPushed,
  spoolProposal,
  listSpool,
  readLedger,
  appendLedger,
  quietLookDue,
  quietLookOnce,
} from "./proactive.mjs";

export const rules = {
  minutesOfDay,
  DEFAULT_HOURS,
  inAllowedHours,
  gateDecision,
  claimRefusal,
  factKeyOf,
  decidePush,
  stateFingerprint,
  readLastLook,
  recordLook,
  lookOnce,
  checkProposal,
  markPushed,
  spoolProposal,
  listSpool,
  readLedger,
  appendLedger,
  quietLookDue,
  quietLookOnce,
};
