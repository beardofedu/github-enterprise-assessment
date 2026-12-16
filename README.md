# GitHub Enterprise Assessment

A local dashboard and CLI for identifying improvement opportunities in a GitHub enterprise. It combines read-only GitHub API evidence with an assessor questionnaire and produces prioritized reports aligned with the [GitHub Well-Architected Framework](https://learn.github.com/well-architected).

This is an independently defined rubric and maturity model, not an official GitHub certification or a comprehensive security audit. Results are indicators for human review, not proof of compliance.

Read the [user guide](https://beardofedu.github.io/github-enterprise-assessment/) for a screenshot walkthrough, setup, and troubleshooting, or browse the [changelog](https://beardofedu.github.io/github-enterprise-assessment/changelog.html).

![Example assessment dashboard using fictional demo evidence](docs/images/assessment-dashboard.png)

## Requirements

- Node.js 20 or later.
- npm, to install and serve the dashboard's local Primer CSS.
- For live collection, a GitHub token or an authenticated [GitHub CLI](https://cli.github.com/) session. The app uses `GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token`.

Install the dependencies in the application directory before starting the dashboard or generating HTML reports:

```sh
npm ci
```

If Primer CSS is missing, the dashboard stops with this instruction instead of displaying an unstyled page. Restart the dashboard after installing dependencies.

## Try the demo

```sh
npm run demo
```

Open the displayed local URL. The demo uses fictional evidence and saves questionnaire answers to `answers.demo.json`. Press Ctrl+C to stop the server.

### Application updates and shutdown

On startup, commands check the public application repository's latest `main` commit on GitHub. In an interactive terminal, a clean Git checkout on `main` prompts to install an available update. Accepting fetches the official repository, fast-forwards to the checked commit, and runs `npm ci` in the application directory. The command then stops; rerun it to load the updated functionality. Updates never reset local changes or switch branches. Dirty or feature-branch checkouts require a manual update. Ignored evidence and answers are preserved.

The check does not send tokens or assessment data, uses a three-second network timeout, and warns without blocking your assessment if GitHub is unavailable. Noninteractive commands never install updates. Pass `--skip-update-check` for offline use or automation, for example `npm run demo -- --skip-update-check`. Help does not contact GitHub. This checks application code, not the separate official GitHub product updates digest.

Ctrl+C, termination, and terminal hangup close the dashboard and its connections. The application also monitors its launching process and shell, so force-quitting the terminal does not leave the local dashboard running. Closing the browser alone does not stop the server. Answers already saved remain on disk.

## Assess an enterprise

```sh
gh auth login
node bin/gh-waf-assess.js run --enterprise YOUR_ENTERPRISE_SLUG
```

The command collects evidence into `evidence.json`, starts a dashboard on `http://127.0.0.1:4173`, and saves answers to `answers.json`. Complete the questionnaire to assess controls that cannot be determined from the API.

Existing answers in `answers.json` are loaded automatically when the dashboard starts. Use `--answers path/to/answers.json` with `run` or `serve` to load and continue saving to another file.

You can also select **Load answers.json** in the dashboard to start from a saved answers file. Imports update matching answers and notes, keep other answers and collected evidence, and save to the dashboard's configured answers file. Files must be JSON objects keyed by control ID (not exported assessment reports), no larger than 64 KiB. Each value may be `"yes"`, `"partial"`, `"no"`, or `"na"`, or an object such as `{ "answer": "partial", "notes": "Review in progress" }`; notes are limited to 4,000 characters. See [`examples/answers.example.json`](examples/answers.example.json). Invalid imports are rejected without changing existing answers.

To collect and report separately:

```sh
node bin/gh-waf-assess.js collect --enterprise YOUR_ENTERPRISE_SLUG --out evidence.json
node bin/gh-waf-assess.js serve --evidence evidence.json
node bin/gh-waf-assess.js assess --evidence evidence.json --answers answers.json --format md --out reports/assessment.md
node bin/gh-waf-assess.js assess --evidence evidence.json --answers answers.json --format html --out reports/assessment.html
```

Reports can also be downloaded from the dashboard. HTML reports include Primer CSS so they retain their styling when opened offline. Use `--format json` for machine-readable output, and `--fail-under N` to exit with code 2 when the overall score is below a threshold.

Run `node bin/gh-waf-assess.js help` to list commands. For usage, options, and an example for one command, run `node bin/gh-waf-assess.js help collect` or `node bin/gh-waf-assess.js collect --help`. Help works offline.

To compare two saved JSON assessment reports, run `node bin/gh-waf-assess.js compare --before old-assessment.json --after new-assessment.json --skip-update-check`. The comparison lists observed status transitions and warns when rubric, scope, sampling, or evidence availability changed, or when older reports lack comparison metadata. A transition is not proof of remediation: verify comparable access, scope, and evidence, particularly when warnings appear. Add `--format json` for machine-readable output. Keep both reports secure.

### Optional remediation scripts

For failing or partial controls with reliable APIs (GOV-05, GOV-06, GOV-07, GOV-08, SEC-01 to SEC-05, SEC-08, and SEC-09), **Download task** also includes a Bash script that uses `gh api` and is pre-filled with the affected organizations or repositories. The tool only generates the text; it never runs scripts or sends write requests. Scripts default to a dry run that prints current values, rollback values, and planned requests. `--apply` requires a separate short-lived token in `GH_TOKEN` (or `GH_ENTERPRISE_TOKEN` for GitHub Enterprise Server), and the script verifies each change. Ruleset and code security configuration scripts are templates that need organization-specific choices. Identity provider, two-factor authentication, IP allow list, and audit log streaming controls have written guidance only. See the [remediation scripts guide](https://beardofedu.github.io/github-enterprise-assessment/remediation-scripts.html) for the token permissions each setting needs.

## Post-breach hardening review

After an incident has been contained, use the post-breach profile to answer "how do we not get breached the same way again?" It reuses the same dashboard, questionnaire, reports, and `compare` command with a separate rubric, [`rubric/post-breach.json`](rubric/post-breach.json), organized as **Contain now**, **Harden next**, and **Detect and respond**.

This is a hardening and residual-risk review, not a forensic investigation. Complete incident response and confirm attacker access has been removed before relying on the results.

```sh
node bin/gh-waf-assess.js serve --demo --profile post-breach   # fictional incident data
node bin/gh-waf-assess.js rubric --profile post-breach         # controls and incident entry points
node bin/gh-waf-assess.js run --profile post-breach --enterprise YOUR_ENTERPRISE_SLUG \
  --incident-vectors leaked-credential,third-party-integration --incident-start 2026-10-06 --incident-end 2026-10-20
```

**Incident intake.** Interactive sessions prompt for anything not given as a flag:

- `--incident-vectors`: the entry points involved. Use `leaked-credential`, `compromised-account`, `supply-chain`, `third-party-integration`, `insider`, or `data-exposure`. Leave them blank if the entry point is unknown. Controls mapped to the selected entry points are labeled incident-related, and their improvement priority is doubled.
- `--incident-start` and `--incident-end` (`YYYY-MM-DD`, end inclusive and optional): the incident window. It bounds the audit log query and the rotation, credential, webhook, app installation, and deploy key checks. Without a start date, window-dependent checks are reported as not assessed or flag every item for review.

The incident context is recorded in the evidence file. `serve` and `assess` use it automatically, and accept `--incident-vectors` to reprioritize without recollecting. Changing the window requires recollecting. `compare` warns when the incident context differs between reports.

**Additional read-only evidence.** With `--profile post-breach`, collection also reads organization Actions secret names and update dates, SAML SSO credential authorizations, organization webhooks (destination host names and whether each URL uses HTTPS), GitHub App installations, deploy keys on sampled repositories, and high-risk organization audit log events in the incident window (counted by action). Secret values, key material, credential identifiers, and full webhook URLs are never stored. For full coverage, add the `read:audit_log`, `admin:org_hook`, and `admin:org` scopes; missing access becomes a coverage gap.

**Confirming flagged findings.** Some checks flag items for human review rather than proving a problem: credentials authorized, webhooks or app installations changed, write-enabled deploy keys added, and high-risk audit events during the window. After you verify them, answer the matching question in the questionnaire. Confirmations are tied to the finding and evidence state reviewed; if either changes, the question must be answered again. The report keeps the automated finding next to your answer and records the source as `assessor-confirmed`.

Audit evidence includes a digest of collected events so that event changes invalidate previous confirmations without storing raw event contents.
Collection records GitHub Cloud's 180-day audit retention boundary. PB-06 remains unassessed when the requested window starts before that boundary, even if the API returns no events; review retained audit log streaming data instead. GitHub Enterprise Server retention is deployment-specific, so its temporal coverage remains unverified and requires assessor review. Evidence also records the high-risk audit actions it counted; PB-06 is unassessed when they differ from the selected rubric's `highRiskAuditActions` (for example, after the daily mappings workflow updates them, or with a custom rubric that omits the list), so recollect after the list changes.

### Keeping post-breach mappings current

The scheduled [Keep post-breach mappings current](.github/workflows/post-breach-mappings.md) [agentic workflow](https://github.github.com/gh-aw/) runs daily. It reviews the GitHub changelog, the GitHub security blog, and each rubric reference link. It updates the entry point mappings, guidance links, manual controls, and high-risk audit log actions (`highRiskAuditActions`), validates the rubric, and opens a draft pull request that cites its sources. Its pull requests can change only [`rubric/post-breach.json`](rubric/post-breach.json), so it never changes code, automated checks, or scoring. When a change needs a new automated check, it opens an issue instead. Run `npm test` before merging its pull requests. Setup:

1. Install the [`gh aw` extension](https://github.github.com/gh-aw/setup/cli/) and run `gh aw secrets bootstrap` to configure the Copilot engine token.
2. Enable **Settings > Actions > General > Allow GitHub Actions to create and approve pull requests**.
3. After editing [`.github/workflows/post-breach-mappings.md`](.github/workflows/post-breach-mappings.md), run `gh aw compile post-breach-mappings` and commit the regenerated `.lock.yml` file.

Start a run manually with `gh aw run post-breach-mappings`.

## Access and coverage

### Read-only safeguards

All assessment commands and dashboard actions are read-only with respect to GitHub: they do not apply recommendations or change enterprise, organization, repository, security, or user settings. The API client explicitly sends REST GET requests and parses GraphQL documents before sending them, rejecting mutations, subscriptions, and non-query documents locally. GraphQL queries use HTTP POST, but cannot contain write operations. Authenticated requests do not follow redirects. There is no write-mode flag or remediation action.

Read-only operation does not mean every credential is read-only. Some administrative read endpoints require broad classic scopes such as `repo`, `admin:org`, or `write:org`, which can permit writes in other applications. Prefer read-only fine-grained permissions where supported, accept coverage gaps rather than expanding access unnecessarily, and revoke assessment credentials when finished. Suggested authentication commands are displayed for manual review, never executed by the dashboard.

The app still writes local evidence, answers, reports, and browser preferences. Separately, an application update can change the local application checkout and dependencies only after confirmation; use `--skip-update-check` to disable that check. These local operations do not change the assessed GitHub enterprise.

### Required access

Use an identity with access to the enterprise and its organizations. Enterprise-owner and organization-owner permissions may be needed for administrative settings; repository and security-alert visibility also depends on the identity's access. For a classic personal access token or `gh` OAuth token, scopes such as `read:enterprise`, `read:org`, `repo`, `security_events`, and `read:audit_log` may be needed depending on the checks and repositories. Enterprise audit-log streaming endpoints require a classic token with `read:audit_log`. Authorize the token for SAML SSO where required.

Start with the least access appropriate for your assessment. Limited access, unsupported API fields, and failed requests become coverage gaps rather than failures. Review the dashboard's coverage gaps and the discovery warning before interpreting scores. When a gap is caused by a missing token scope, the dashboard and Markdown report show a copyable `gh auth refresh` command with the required scopes. A fine-grained token or GitHub App installation token may cover a subset of endpoints; GitHub App authentication is not implemented by this tool.

Missing repository feature statuses are excluded from the corresponding repository ratio rather than treated as disabled. A control's result may still reflect only the available organizations or repositories; inspect its detailed results before extrapolating.

By default the collector discovers organizations through the enterprise API. It first checks each organization's repository counts, reports the enterprise footprint, and estimates a minimum API request count. For large footprints, rerun with the suggested `--duration MINUTES` value to pace API request starts across a longer collection window. The estimate excludes additional pagination and ruleset-detail requests, so the collection may take longer than the requested duration. If the enterprise is not available to the authenticated token (wrong slug, missing `read:enterprise` scope, not an enterprise member, or SSO not authorized), collection stops with an error. In an interactive terminal you are asked whether to collect the organizations visible to the token instead; otherwise the tool prints steps for granting enterprise access (for example `gh auth refresh -s read:enterprise,read:org`). Pass `--use-token-orgs` to fall back to token-visible organizations without prompting, which may not match the enterprise. Use `--orgs org-one,org-two` to specify scope explicitly. Repository inventory is capped at 1,000 per organization and deep inspection samples 25 active repositories by default; adjust these with `--max-repos` and `--sample`. Samples and truncated inventories are not comprehensive.

The default sample selects the most recently pushed active repositories. Use `--sample-strategy stratified --sample-seed YOUR_SEED` to choose a reproducible per-organization sample spread across repository visibility categories. The strategy and seed are recorded in evidence. Selection applies only to the collected inventory, so a truncated inventory can still bias the sample; this is not a statistical guarantee of representativeness.

For GitHub Enterprise Server, supply `--api-url https://HOST/api/v3` and authenticate with a token for that host. API availability differs by version, so some checks may be unavailable.

## Rubric and scoring

The bundled rubric has 44 controls: 15 Governance, 13 Application Security, 6 Architecture, 5 Collaboration, and 5 Productivity. Controls use automated evidence or manual answers, with references, suggested remediation, why to implement it, and considerations for when it may not fit. List them with:

```sh
node bin/gh-waf-assess.js rubric
```

Pass, partial, and fail are scored as 1, 0.5, and 0, weighted by control importance. Each control has a weight from 1 to 3: 3 is High severity, 2 is Medium, and 1 is Low. A weight-3 control counts three times as much as a weight-1 control in pillar and overall scores. Improvement priority is the weight multiplied by the gap (`1 - score`), so a failed weight-3 control has priority 3 and a partial weight-2 control has priority 1. Unknown, unanswered, and not-applicable controls are excluded from scores; coverage shows the percentage of applicable controls that were scored. A high score with low coverage is not a complete assessment. The maturity labels are Initial (<40), Developing (40–59.9), Defined (60–74.9), Managed (75–89.9), and Optimized (90–100).

The improvements view also shows known affected entities and evidence limitations. Optionally enter assessor impact and effort (low, medium, high) and select **Assessor quick wins** to sort by impact divided by effort; items missing either input appear last, with the original priority breaking ties. This is a planning aid, not a change to scores, and scope and confidence are not included in the calculation. Inputs are saved in browser storage for the current enterprise and organization scope; they are not included in downloaded reports and can be lost when browser data is cleared.

Select a pillar summary card to open All controls filtered to that pillar. Any existing status filter is retained; the card's guidance link opens the Well-Architected checklist.

Select an automated finding to see its collected repository or organization results. Unavailable settings and unsampled repositories are marked as not assessed; the list identifies truncated or unavailable inventories. Use **Export .md** in the results dialog to download the grouped list as a Markdown file named for the control.

Control coverage does not measure how many organizations or repositories were assessed. For controls with entity-level results, the dashboard and reports separately show assessed versus known applicable entities. Truncated or unavailable inventories make the true total unknown; sampled controls are identified explicitly. Failed organization discovery is flagged because it also limits repository scope. Manual answers and controls without an entity breakdown do not have an entity coverage percentage.

To customize controls or scoring, copy `rubric/well-architected.json` (or `rubric/post-breach.json`) and pass `--rubric path/to/rubric.json`. New automated controls also require a matching check implementation in `src/checks.js`.

Use **Download task** on a finding or coverage gap to export a Markdown implementation task with known affected scope, evidence limitations, recommendation, rationale, references, and editable planning fields for owner, priority, effort, dependencies, and success criteria. Scope and roles must be confirmed by an assessor; the export may contain organization or repository names. The dashboard and collector are read-only and do not change GitHub settings; follow [`docs/implementation-guide.md`](docs/implementation-guide.md) and review the [daily official updates digest](docs/official-updates.md) before applying changes. A scheduled GitHub Actions workflow refreshes that digest from the GitHub Docs source repository, Changelog, and Blog each day.

## Privacy

The dashboard binds to loopback and the collector only makes read-only GitHub API requests. Evidence, answers, assessment JSON, and exported reports can contain repository and organization names, sensitive enterprise configuration, and assessor notes; keep them secure and do not commit them. Default output filenames are ignored by Git, but custom output paths may not be.

## Primer and accessibility

The dashboard uses locally served Primer CSS, Primer component styles and color tokens, semantic landmarks and headings, labeled form controls, visible keyboard focus, responsive layouts, and accessible status and tab interactions. Use the header selector to choose System, Light, Dark, High contrast, or Colorblind; the browser saves this preference locally when available. The selector is also available in exported HTML reports. Its accessibility test checks Primer styling and header contrast, including offline HTML reports. It also runs axe after saving a questionnaire answer and at a narrow viewport, and checks keyboard navigation. Automated checks are guardrails, not a substitute for human review with keyboard-only interaction, browser zoom, VoiceOver/Safari, and NVDA/Chrome.

## Development

```sh
npm test
npm run test:a11y
```

The accessibility test requires Playwright's Chromium browser. If it is not installed yet, run `npx playwright install chromium`.

### Documentation site

The static user guide, remediation scripts guide, and changelog live in [`docs/index.html`](docs/index.html), [`docs/remediation-scripts.html`](docs/remediation-scripts.html), and [`docs/changelog.html`](docs/changelog.html). To preview them locally, install dependencies and generate the Primer stylesheet:

```sh
npm ci
npm run docs:primer
```

Then open the HTML locally; no site generator is required. Add user-facing changes to the changelog with links to the affected guide sections. Keep project changes separate from the upstream official updates digest.

Run `npm run docs:screenshots` to refresh the four walkthrough screenshots from bundled fictional evidence and example answers. This requires Playwright Chromium, uses loopback port 4174, and cleans up its temporary answers. Never capture live enterprise data for the public site. Run `npm run test:docs` to check local links, screenshots, accessibility, and desktop/mobile reflow.

In repository **Settings > Pages**, select **GitHub Actions** as the build source. The Documentation site workflow checks pull requests and deploys after changes merge to `main` (or a manual run on `main`). Only the explicitly staged HTML, CSS, and demo screenshots are published, not assessment outputs. The first deployment must finish before the documentation URL is available.

## Community

Contributions are welcome; see the [contribution guide](CONTRIBUTING.md) and
[Code of Conduct](CODE_OF_CONDUCT.md). Read the [accessibility statement](ACCESSIBILITY.md)
and [security policy](SECURITY.md) for reporting guidance.

This project is available under the [MIT License](LICENSE).
