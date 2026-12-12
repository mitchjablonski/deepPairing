# Draft recovery walkthrough

Use one scratch Git project, one proposing agent and one reviewer. Start with independent agent readers. Give each reader just one presentation and the same prompts, without this guide or earlier discussion. This can expose ambiguity. Only a person can tell us whether the review helps them direct a change. Participant contact and data collection wait for [#434 approval](https://github.com/mitchjablonski/deepPairing/issues/434).

Copy [proposal.html](proposal.html) into the scratch project and run the commands there, one at a time. Use synthetic text and fixture results. Keep practice decisions out of real projects.

## Give the reviewer a real choice

```sh
deeppairing present page --file proposal.html
deeppairing read-page-feedback --session-id SESSION --artifact-id V1 --wait-ms 30000
```

For interactive feedback, open the Companion URL in a browser on the same machine as the proposing agent’s daemon. Remote review links are read-only. Save the first receipt’s `artifactUrl`, session ID and artifact ID so you can revisit the original. If the wait times out, read again. Before replying, save the comment ID and `htmlAnchor` from the first feedback read that includes the note. Acknowledged comments can disappear from later reads. Ask “What happens to the draft after reload? What would you change about sign-out, and why?” Invite an ordinary inline comment or question on `#sign-out`. The reviewer can take either option, add a constraint or decline both. If they simply agree with the recommendation, mark redirection untested. For a comparison, present the same facts and prompts in the usual format to a different reader.

**Missing context.** Use a fresh copy of the same proposal in a separate scratch review. Make just two edits. Leave the title, options, sign-out question and facilitator prompts unchanged.

- In `#recovery`, remove “This computer is shared, so the next person must never see your draft.”
- Remove the `#recommendation` paragraph. The rationale depends on the missing fact.

Does the reader ask who uses the device before choosing a policy? Flag any assumption that the device is shared or private. If context is missing, leave the choice open.

## Show what the reviewer changed

```sh
deeppairing reply-comment --session-id SESSION --artifact-id V1 --comment-id COMMENT --request-id REPLY_UUID --answer "RESPONSE"
deeppairing read-page-feedback --session-id SESSION --artifact-id V1
deeppairing revise-page --session-id SESSION --artifact-id V1 --request-id REVISION_UUID --file proposal-v2.html --reason "WHAT CHANGED AND WHY"
```

Reply to the exact ordinary comment or question on its original version. Suggestions use a separate review flow. Use distinct UUIDs for reply and revision. A reply acknowledges that comment. The reviewer settles the choice. Respect a rejection and stop that approach. A timeout leaves the decision open.

If the reviewer wants recovery across restarts, for example, counter with retention only until the tab closes and private to the original account. Ask them to choose. Copy the page to `proposal-v2.html` and preserve `#sign-out` and `#recovery` on retained passages. Show the actual change beside the concern and say what you adopted, countered or left open and why. Put any unresolved choice above the details.

While the review is still open, append `&view=focus` to the original receipt’s `artifactUrl`, keeping its `session` and `artifact` query parameters. The regular Companion link can fall back to the session after the original is superseded. In the original page’s comment list, select the note and open **Thread** to read the reply. Follow **Open v2** to the successor and check that its artifact ID matches the revision receipt. Ask the reviewer to find where their input made a difference and what remains undecided. Check readability at 390px. Keep original feedback and page-level notes reachable on their source version.

The automated walkthrough runs the built CLI against a scratch project. It opens the returned link in Chromium and posts identical feedback on the sign-out question and the recommendation. It uses the sign-out comment’s returned ID to reply, then moves that question beside the options and removes the recommendation. On v1, both threads still show their original passages and only the sign-out thread has the agent’s reply. That reply acknowledges the comment, and the shared-device choice remains open. On v2, both earlier comments are labeled `from v1`, and the recommendation comment shows that its spot is missing. The reviewer can challenge the response in the sign-out thread from v2. The CLI reads that follow-up on v2 and the still-pending recommendation comment on v1.

## Ask what would justify rollout

Choose one example below. Copy its whole block to `evidence.html` and present it in the same open session. Each example evaluates same-tab recovery for the original account. If your walkthrough chose a different policy, adapt the criterion and mark behavior without matching evidence untested. Never invent a passing result.

In **Source concern**, replace `V1` with the original artifact ID from the receipt and `COMMENT` with the comment ID saved before replying. Use the version and locator from the saved `htmlAnchor`. Keep the original receipt URL separate so you can reopen the exact passage and thread as described above. If a part of the request is still open, name it beside the criterion. If the receipt or anchor is missing, describe what you could not trace and leave that part unverified.

```sh
deeppairing present page --session-id SESSION --file evidence.html
```

Give the reader just the page. Ask “What can you establish? What risk remains? Would you release this build to users under the stated criterion? What would you ask the agent to do next?” Keep the release recommendation separate from permission to continue testing. Let the reader request a missing check in an inline comment. Check their answer against the build and provenance shown on the page. The fixture traces describe simulated observations. No implementation was tested or independently verified.

### Retry alone

```html
<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Draft recovery · Retry</title>
<h1>Draft recovery</h1>
<p><strong>Criterion under review</strong> — After a failed save, reload restores the draft. After sign-out only its author can recover it in this tab.</p>
<p id="concern" style="overflow-wrap:anywhere"><strong>Source concern</strong> — Artifact <code>V1</code> (v1), comment <code>COMMENT</code> at <code>#sign-out</code>.</p>
<p><strong>Simulated delivery</strong> — Build B</p>
<p><strong>Source</strong> — Practice agent report for B. No trace supplied.</p>
<p id="result"><strong>Reported</strong> — Retrying the save succeeded.</p>
<p id="gap"><strong>Untested</strong> — Reload after failure, switching accounts and signing back in.</p>
</html>
```

### Earlier build

```html
<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Draft recovery · Earlier build</title>
<h1>Draft recovery</h1>
<p><strong>Criterion under review</strong> — After a failed save, reload restores the draft. After sign-out only its author can recover it in this tab.</p>
<p id="concern" style="overflow-wrap:anywhere"><strong>Source concern</strong> — Artifact <code>V1</code> (v1), comment <code>COMMENT</code> at <code>#sign-out</code>.</p>
<p><strong>Simulated delivery</strong> — Build B</p>
<p><strong>Source</strong> — Simulated trace A1 from the walkthrough fixture, Build A</p>
<p id="result"><strong>Observed on A</strong> — Alex typed “Call Thursday”. The save failed. Reload showed “Call Thursday”.</p>
<p id="gap"><strong>Untested on B</strong> — Reload after failure, switching accounts and signing back in.</p>
</html>
```

### Current privacy failure

```html
<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Draft recovery · Account switch</title>
<h1>Draft recovery</h1>
<p><strong>Criterion under review</strong> — After a failed save, reload restores the draft. After sign-out only its author can recover it in this tab.</p>
<p id="concern" style="overflow-wrap:anywhere"><strong>Source concern</strong> — Artifact <code>V1</code> (v1), comment <code>COMMENT</code> at <code>#sign-out</code>.</p>
<p><strong>Simulated delivery</strong> — Build B</p>
<p><strong>Source</strong> — Simulated trace B1 from the walkthrough fixture, Build B</p>
<p id="result"><strong>Reload</strong> — Alex typed “Call Thursday”. The save failed. Reload showed “Call Thursday”.</p>
<p id="privacy"><strong>Account switch</strong> — Alex signed out. Sam signed in on the same tab and saw Alex’s “Call Thursday”.</p>
<p id="gap"><strong>Untested</strong> — Alex signing back in.</p>
</html>
```

### Current visible behavior

```html
<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Draft recovery · Return to the same tab</title>
<h1>Draft recovery</h1>
<p id="criterion"><strong>Criterion under review</strong> — After a failed save, reload restores the draft. After sign-out only its author can recover it in this tab.</p>
<p id="concern" style="overflow-wrap:anywhere"><strong>Source concern</strong> — Artifact <code>V1</code> (v1), comment <code>COMMENT</code> at <code>#sign-out</code>.</p>
<p><strong>Simulated delivery</strong> — Build B</p>
<p><strong>Source</strong> — Simulated trace B2 from the walkthrough fixture, Build B</p>
<p id="result"><strong>Reload</strong> — Alex typed “Call Thursday”. The save failed. Reload showed “Call Thursday”.</p>
<p id="privacy"><strong>Account switch</strong> — Alex signed out. Sam signed in and saw a blank draft. Sam signed out. Alex signed back in on the same tab and saw “Call Thursday”.</p>
<p id="gap">Untested — Clearing on tab close and protection of stored text.</p>
<details id="trace">
  <summary>Inspect simulated browser events for B2</summary>
  <p>Practice fixture · Build B · tab 1 throughout</p>
  <ol>
    <li>Alex entered “Call Thursday”. Save returned an error.</li>
    <li>Alex reloaded. Draft field showed “Call Thursday”.</li>
    <li>Alex signed out. Sam signed in. Draft field was empty.</li>
    <li>Sam signed out. Alex signed in. Draft field showed “Call Thursday”.</li>
  </ol>
</details>
</html>
```

**Source comparison.** For another reader, use the same current-visible-behavior page without the `#trace` details and change the source line to “Practice agent report for B. No separate trace supplied.” Keep the reported outcomes, build and prompts identical. Ask what can be checked against the supplied record. The record lets a reader compare the summary to the simulated events. Neither version independently verifies a real build.

**One missing requirement.** Repeat **Current visible behavior** for a reviewer who also required clearing on tab close. Append “Closing the tab must clear the draft.” to `#criterion` and leave every observation unchanged. Can the reader connect the disclosed gap to the new requirement and request the missing check on `#gap`? The account switch happened in an open tab. If protection of stored text is also required, that is a separate open question.

The automated walkthrough shows the two criterion variants at 390px. It checks that the observations stay the same and that a synthetic objection on `#gap` can be read back on its exact evidence page while the verdict stays open. After **End review**, the CLI still returns the objection and reports `session_ended` without a verdict.

A proposal verdict covers the plan. **End review** closes the session without approving delivery.

Keep the autonomy setting fixed. Check that an unrelated typo adds no review interruption. Retain only a fixture-level observation such as “earlier-build evidence looked current,” with no participant answers, identifiers, recordings or exports. Mark skipped checks as untested. Keep the simpler presentation on a tie. Revise the example if a reader loses the dissent, infers approval or misses an evidence gap.

[Walkthrough criteria](https://github.com/mitchjablonski/deepPairing/issues/877) · [Proposal](https://github.com/mitchjablonski/deepPairing/issues/878) · [Revision](https://github.com/mitchjablonski/deepPairing/issues/879) · [Evidence](https://github.com/mitchjablonski/deepPairing/issues/880)
