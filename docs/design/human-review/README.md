# Draft recovery walkthrough

Use one scratch Git project, one proposing agent and one reviewer. Start with independent agent readers. Give each reader just one presentation and the same prompts, without this guide or earlier discussion. This can expose ambiguity. Only a person can tell us whether the review helps them direct a change. Participant contact and data collection wait for [#434 approval](https://github.com/mitchjablonski/deepPairing/issues/434).

Copy [proposal.html](proposal.html) into the scratch project and run the commands there, one at a time. Use synthetic text and fixture results. Keep practice decisions out of real projects.

## Give the reviewer a real choice

```sh
deeppairing present page --file proposal.html
deeppairing read-page-feedback --session-id SESSION --artifact-id V1 --wait-ms 30000
```

For interactive feedback, open the Companion URL in a browser on the same machine as the proposing agent’s daemon. Remote review links are read-only. Keep the first receipt’s `artifactUrl` to revisit the original. Use its session and artifact IDs. If the wait times out, read again before replying. Ask “What happens to the draft after reload? What would you change about sign-out, and why?” Invite an ordinary inline comment or question on `#sign-out`. The reviewer can take either option, add a constraint or decline both. If they simply agree with the recommendation, mark redirection untested. For a comparison, present the same facts and prompts in the usual format to a different reader.

## Show what the reviewer changed

```sh
deeppairing reply-comment --session-id SESSION --artifact-id V1 --comment-id COMMENT --request-id REPLY_UUID --answer "RESPONSE"
deeppairing read-page-feedback --session-id SESSION --artifact-id V1
deeppairing revise-page --session-id SESSION --artifact-id V1 --request-id REVISION_UUID --file proposal-v2.html --reason "WHAT CHANGED AND WHY"
```

Reply to the exact ordinary comment or question on its original version. Suggestions use a separate review flow. Use distinct UUIDs for reply and revision. A reply acknowledges that comment. The reviewer settles the choice. Respect a rejection and stop that approach. A timeout leaves the decision open.

If the reviewer wants recovery across restarts, for example, counter with retention only until the tab closes and private to the original account. Ask them to choose. Copy the page to `proposal-v2.html` and preserve `#sign-out` and `#recovery` on retained passages. Show the actual change beside the concern and say what you adopted, countered or left open and why. Put any unresolved choice above the details.

Use the revision receipt’s new `artifactId` to review the successor. Ask the reviewer to find where their input made a difference and what remains undecided. Check readability at 390px. Keep original feedback and page-level notes reachable on their source version. To challenge anchoring, place identical synthetic comments on the two passages before revision, move one passage and remove another selected phrase. Check whether the reviewer can find both original notes.

## Ask what would justify rollout

While the review is open, save one example below at a time as `evidence.html` and present it in the same session. Treat them as independent scenarios. Keep the criterion, substitute the agreed policy, and include only the applicable heading and result each time. If the choice is still open or the reviewer added a condition the fixture does not cover, label it untested. Never invent a passing check.

```sh
deeppairing present page --session-id SESSION --file evidence.html
```

```html
<h1>Draft recovery evidence</h1>
<p>Illustration only. Build B represents the delivered revision. No tests ran for this exercise.</p>
<p>Review concern and criterion — [original selection and agreed behavior, with proposal version].</p>
<h2>Current retry only</h2>
<p>Build B · agent report · draft retry passed. Failed save then reload and account switching were not run.</p>
<h2>Reload on an earlier build</h2>
<p>Build A · earlier fixture result · the entire draft returned after a failed save and reload. Build B reload and account switching remain untested.</p>
<h2>Matching checks on the current build</h2>
<p>Build B · synthetic trace · Alex types “Call Thursday”. Save fails. After reload, Alex sees “Call Thursday”. Alex signs out and Sam signs in. Sam sees a blank draft. Alex signs back in [observed result for the chosen policy].</p>
```

For discard, Alex sees a blank draft after signing back in. For retention, Alex sees “Call Thursday” in the same tab until it closes. The sample shows what appeared on screen. It leaves protection of stored text and clearing on tab close untested. If the reviewer asks for either, keep that concern open even when the visible behavior matches. To exercise a current failure, substitute a lost draft or a failed privacy check. Ask “What can you establish here? Would you proceed? What risk remains?” An agent report alone cannot independently verify a result. A proposal verdict covers the plan. **End review** closes the session without approving delivery.

Keep the autonomy setting fixed. Check that an unrelated typo adds no review interruption. Retain only a fixture-level observation such as “earlier-build evidence looked current,” with no participant answers, identifiers, recordings or exports. Mark skipped checks as untested. Keep the simpler presentation on a tie. Revise the example if a reader loses the dissent, infers approval or misses an evidence gap.

[Walkthrough criteria](https://github.com/mitchjablonski/deepPairing/issues/877) · [Proposal](https://github.com/mitchjablonski/deepPairing/issues/878) · [Revision](https://github.com/mitchjablonski/deepPairing/issues/879) · [Evidence](https://github.com/mitchjablonski/deepPairing/issues/880)
