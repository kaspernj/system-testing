## Added

- add `Browser.getCookies()` so a run can read the cookie jar it is about to clear
- add `WebDriverDriver.recordObservedLatency()` so a completed browser-command round trip feeds the same responsiveness estimate the lookup budgets use
- cover the unchanged-session path, the cookie and route verification, and the state-change counting in `spec/system-test-run.spec.js` and `spec/browser.spec.js`

## Changed

- `SystemTest.run(...)` verifies the per-example reset instead of always re-applying it: an example that changed no session state skips the cookie wipe when the jar is already empty and skips the re-navigation when the session is still on the root path
- scale the per-example teardown budget to the session's measured responsiveness instead of a flat 10 s, bounded by the calibrator ceiling
- keep the full wipe and re-navigation as the default for an example that interacted, navigated, ran page code, or failed, and for a native app session, whose cookie jar UiAutomator2 cannot read and whose route cannot be compared
