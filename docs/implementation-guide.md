# Implementing assessment findings

Assessment collection, questionnaire answers, and dashboard actions are read-only with respect to GitHub settings. **Download task** exports a manual Markdown checklist; it never changes GitHub. All findings require a human to apply and verify approved changes through the organization's existing change-control process.

## Suggested workflow

1. Review the finding and its linked official guidance. A failed or partial result can affect only some organizations or repositories; confirm the scope and fill in the exported owner, effort, dependencies, and success criteria before making changes. Sampled, unavailable, or truncated evidence may omit affected entities.
2. Agree on the intended policy with enterprise, organization, security, and repository owners as appropriate. Consider exceptions, licensing, availability, and the impact on developers.
3. Apply the approved change through GitHub settings, a supported API, or your existing configuration-management process, outside this assessment tool. Assessment requests are read-only, but some required classic token scopes can also permit writes in other applications; do not assume the credential itself is read-only.
4. Verify the setting in GitHub and re-run collection. For process controls, record the evidence and answer the questionnaire.
5. Revisit the [official updates digest](official-updates.md) and source links before implementation; GitHub features and available settings change over time.

Unknown and unanswered items are coverage gaps, not confirmed configuration failures. Resolve missing access or evidence, or provide an assessor answer, before treating those items as changes to implement.

## Optional remediation scripts

For some settings, the downloaded task includes a Bash script pre-filled with the affected organizations or repositories. The assessment never runs it. To use a script:

1. Review the script and edit its target list to the approved scope. Rulesets and code security configurations are templates; complete the marked choices.
2. Run it without arguments for a dry run. Keep the output, which records current values for rollback.
3. Create a separate, short-lived token with the access listed in the script header, export it as `GH_TOKEN` (or `GH_ENTERPRISE_TOKEN` for GitHub Enterprise Server), and run the script with `--apply`.
4. Unset and revoke the token, then re-run collection.

See the [remediation scripts guide](https://beardofedu.github.io/github-enterprise-assessment/remediation-scripts.html) for the token permissions and role required for each setting.

## Scope and trust

The downloaded task, including any optional script, is a starting point, not an automatically applied configuration or a guarantee of compliance. The generated plan must not be used to bypass your organization's review and change-control process.
