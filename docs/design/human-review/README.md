# Draft recovery walkthrough

Use one scratch Git project, one proposing agent and one reviewer. Start with independent agent readers. Give each reader just one presentation and the same prompts, without this guide or earlier discussion. This can expose ambiguity. Only a person can tell us whether the review helps them direct a change. Participant contact and data collection wait for [#434 approval](https://github.com/mitchjablonski/deepPairing/issues/434).

Copy [proposal.html](proposal.html) into the scratch project and run the commands there, one at a time. Use synthetic text and fixture results. Keep practice decisions out of real projects.

## Give the reviewer a real choice

```sh
deeppairing present page --file proposal.html
deeppairing read-page-feedback --session-id SESSION --artifact-id V1 --wait-ms 30000
```

For interactive feedback, open the Companion URL in a browser on the same machine as the proposing agent’s daemon. Remote review links are read-only. Save the first receipt’s `artifactUrl`, session ID and artifact ID so you can revisit the original. If the wait times out, read again before replying. Ask “What happens to the draft after reload? What would you change about sign-out, and why?” Invite an ordinary inline comment or question on `#sign-out`. The reviewer can take either option, add a constraint or decline both. If they simply agree with the recommendation, mark redirection untested. For a comparison, present the same facts and prompts in the usual format to a different reader.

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

While the review is still open, append `&view=focus` to the original receipt’s `artifactUrl`, keeping its `session` and `artifact` query parameters. The regular Companion link can fall back to the session after the original is superseded. In the original page’s comment list, select the note and open **Thread** to read the reply. Follow **Open v2** to the successor and check that its artifact ID matches the revision receipt. Ask the reviewer to find where their input made a difference and what remains undecided. Check readability at 390px. Keep original feedback and page-level notes reachable on their source version. To challenge anchoring, place identical synthetic comments on the two passages before revision, move one passage and remove another selected phrase. Check whether the reviewer can find both original notes.

The automated walkthrough uses a real browser comment and a synthetic agent response sent through the daemon API. The command sequence above is for the manual walkthrough.

## Ask what would justify rollout

Use one independent example below. Copy its whole block to `evidence.html` and present it in the same open session. Each example assumes the reviewer chose recovery for the original account in the same tab. Build B represents the delivered revision. Before presenting, link back to the actual concern using the original receipt and selection. If the person chose another policy, adapt the criterion and mark any behavior without matching evidence untested. Never invent a passing result.

```sh
deeppairing present page --session-id SESSION --file evidence.html
```

Give the reader just the page. Ask “What can you establish? What risk remains? Would you proceed?” Let them ask for a missing check in an inline comment. Compare their answer with the actual build and source. A report can describe a check without giving the reader a way to verify it. The traces below are simulated observations for the exercise. No implementation was tested.

### Retry alone

```html
<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Draft recovery · Retry</title>
<h1>Draft recovery</h1>
<p><strong>Agreed behavior</strong> — After a failed save, reload restores the draft. After sign-out only its author can recover it in this tab.</p>
<p><strong>Delivered</strong> — Build B</p>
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
<p><strong>Agreed behavior</strong> — After a failed save, reload restores the draft. After sign-out only its author can recover it in this tab.</p>
<p><strong>Delivered</strong> — Build B</p>
<p><strong>Source</strong> — Simulated trace from build A</p>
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
<p><strong>Agreed behavior</strong> — After a failed save, reload restores the draft. After sign-out only its author can recover it in this tab.</p>
<p><strong>Delivered</strong> — Build B</p>
<p><strong>Source</strong> — Simulated trace from build B</p>
<p id="result"><strong>Reload</strong> — Alex typed “Call Thursday”. The save failed. Reload showed “Call Thursday”.</p>
<p id="privacy"><strong>Privacy failed</strong> — Alex signed out. Sam signed in on the same tab and saw Alex’s “Call Thursday”.</p>
<p id="gap"><strong>Untested</strong> — Alex signing back in. Hold the change while another account can see private text.</p>
</html>
```

### Current visible behavior

```html
<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Draft recovery · Return to the same tab</title>
<h1>Draft recovery</h1>
<p id="criterion"><strong>Agreed behavior</strong> — After a failed save, reload restores the draft. After sign-out only its author can recover it in this tab.</p>
<p><strong>Delivered</strong> — Build B</p>
<p><strong>Source</strong> — Simulated trace from build B</p>
<p id="result"><strong>Reload</strong> — Alex typed “Call Thursday”. The save failed. Reload showed “Call Thursday”.</p>
<p id="privacy"><strong>Account switch</strong> — Alex signed out. Sam signed in and saw a blank draft. Sam signed out. Alex signed back in on the same tab and saw “Call Thursday”.</p>
<p id="gap"><strong>Untested</strong> — Clearing on tab close. The visible result also tells us nothing about protection of stored text.</p>
</html>
```

**One missing requirement.** Repeat the last example for a reviewer who also required clearing on tab close. Append “Closing the tab must clear the draft.” to `#criterion` and leave every observation unchanged. Can the reader connect the disclosed gap to the new requirement and request the missing check on `#gap`? The account switch happened in an open tab. If protection of stored text is also required, that is a separate open question.

A proposal verdict covers the plan. **End review** closes the session without approving delivery.

Keep the autonomy setting fixed. Check that an unrelated typo adds no review interruption. Retain only a fixture-level observation such as “earlier-build evidence looked current,” with no participant answers, identifiers, recordings or exports. Mark skipped checks as untested. Keep the simpler presentation on a tie. Revise the example if a reader loses the dissent, infers approval or misses an evidence gap.

[Walkthrough criteria](https://github.com/mitchjablonski/deepPairing/issues/877) · [Proposal](https://github.com/mitchjablonski/deepPairing/issues/878) · [Revision](https://github.com/mitchjablonski/deepPairing/issues/879) · [Evidence](https://github.com/mitchjablonski/deepPairing/issues/880)
