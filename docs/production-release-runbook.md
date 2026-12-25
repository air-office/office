# Production GitHub Pages release runbook

**Production origin:** https://air-office.github.io/office/  
**Source repository:** air-ltd/office-suite  
**Deployment repository:** air-office/office

This pipeline is deliberately fail-closed. A missing permission, stale artifact, unverifiable approval, mutable release, or failed live-file check stops publication. Do not bypass a failed gate.

## 1. Required GitHub configuration

### GitHub Pages

In **air-office/office → Settings → Pages**:

- Set **Build and deployment → Source** to **GitHub Actions**.
- Do not configure a custom domain. The reserved origin is `https://air-office.github.io/office/`.
- Confirm the repository is public and the Pages URL is the expected URL.

The workflow checks this configuration before publishing.

### Environments

Create two repository environments in **air-office/office → Settings → Environments**:

| Environment | Required reviewer | Self-review | Deployment branches |
|---|---|---|---|
| `production-prepare` | The sole owner account (numeric user ID `81801445`) | Allowed | Custom policy: only `main` |
| `production` | The sole owner account (numeric user ID `81801445`) | Allowed | Custom policy: only `main` |

For each environment:

- Add exactly that owner as the required reviewer.
- Disable **Prevent self-review**. There is one human owner; do not invent a second approver.
- Use a custom deployment branch policy containing exactly the `main` branch.
- Do not add other reviewers or branches.

The workflow checks the environment IDs, reviewer configuration, self-review setting and branch policy at runtime. The production candidate-summary job has no production environment or production secrets; it creates the exact approval receipt before the publication job reaches the production gate.

Add these environment variables to **both** environments:

- `GITHUB_APP_ID`: numeric ID of the dedicated GitHub App.
- `BWS_GITHUB_APP_KEY_SECRET_ID`: Bitwarden Secrets Manager secret ID containing the app private key encoded as one-line base64.

Add this environment secret to **both** environments:

- `BWS_ACCESS_TOKEN`: a Bitwarden Secrets Manager access token with read access to the private-key secret.

### Dedicated GitHub App

Create or use a dedicated GitHub App. Install it in both organisations, with the following minimum permissions:

| Installation | Repository selection | Permission |
|---|---|---|
| `air-ltd` | Only `office-suite` | Actions: read; Attestations: read |
| `air-office` | Organisation installation | Organisation Administration: read |

The app must be installed/approved by the organisation owner. Store its private key in BWS as a single-line base64-encoded PEM value. Do not put the private key or installation tokens in GitHub repository files, workflow inputs, or release assets.

The workflow mints short-lived installation tokens and scopes the source token to repository ID `1484536517`. The organisation token is used only for the audit log and immutable-release policy reads.

### Organisation audit log

The publication gate requires the organisation audit event `workflows.approve_workflow_job` so the actual approval timestamp can be tied to the exact candidate receipt, workflow run, repository and owner.

The app installation token must be able to read the `air-office` organisation audit log. The authenticated identity must satisfy GitHub's organisation-owner requirement. The workflow fails closed if the endpoint is unavailable, the permission is insufficient, pagination is incomplete, or the event cannot be uniquely matched.

Do not replace the audit timestamp with a job start time, environment update time, workflow clock or commit timestamp.

### Immutable releases

Enable GitHub immutable-release enforcement for `air-office/office` at organisation level. Either:

- enforce immutable releases for all repositories in `air-office`; or
- use the selected-repositories policy and include repository ID `1511103258`.

The workflow verifies the organisation policy before publication and confirms that each Pages bundle, release-authorisation and deployment-verification release actually becomes immutable. It will not publish if the policy is absent or the release is not reported immutable.

### Repository and workflow change control

Before production credentials are used:

- Require PR-only changes to `main` in both repositories.
- Block direct pushes, force pushes and branch deletion.
- Remove routine bypass actors wherever GitHub permits.
- Protect workflow, action, archive-validation, attestation, environment, release and Pages configuration paths.
- Pin third-party Actions to full commit SHAs.
- Keep default workflow token permissions read-only; grant job-level permissions only.
- Keep the GitHub required approving-review count at zero because there is one human owner. The owner's explicit merge decision is the human approval; Worf's review is technical evidence, not a GitHub approval.

The current repository plans and live rulesets must be checked. A written procedure is not a substitute for an enforceable rule.

## 2. Source build prerequisites

The source workflow changes in the stacked `air-ltd/office-suite` PR must be merged before the first production build.

A successful push to `air-ltd/office-suite:main` produces:

- a run/attempt-scoped `site.zip` artifact;
- a separate run/attempt-scoped companion inventory artifact;
- GitHub artifact attestations for both files.

The companion inventory binds every deployed path, size and SHA-256 to the site archive digest and source workflow run. The source archive and inventory artifacts are retained for 90 days so the owner has time to review and approve a candidate. Candidate receipt artifacts are also retained for 90 days; if either expires before publication, the workflow fails closed and a fresh candidate must be created. The target workflow independently verifies the source run, both artifact IDs/digests, both attestations and the ZIP contents.

GitHub artifact-attestation support for the private source repository is a prerequisite. If the source plan or permissions do not support it, production remains blocked; do not silently remove the attestation requirement.

## 3. First production release

1. Merge the reviewed source build changes to `air-ltd/office-suite:main`.
2. Wait for the source `Build and test` workflow to complete successfully, including **Package and attest trusted main artifacts**.
3. Record the successful source run ID, run attempt and exact 40-character source commit SHA.
4. In **air-office/office → Actions → Production Pages release → Run workflow**, enter those three values.
5. Approve the `production-prepare` environment gate. The workflow independently validates the source run/artifacts, attestations and archive, then creates a draft Pages bundle candidate.
6. Review the candidate summary, including the exact source commit, release ID, manifest/bundle digests and complete file inventory.
7. Approve the `production` environment gate only if the candidate is the intended release.
8. The workflow independently verifies the approval-history API and matching organisation audit event, re-fetches the exact candidate assets, publishes the immutable Pages bundle and immutable authorisation record, deploys the exact approved files, checks the live production URLs/hashes, and publishes the immutable deployment-verification record.

A failure at any gate stops the release. Do not re-run with different source values under an old approval; create a new candidate and obtain a new approval.

## 4. Retention and recovery

Retain every Pages bundle release and both linked audit-record releases indefinitely. There is no automatic release cleanup. A bundle is considered known-good only when its immutable authorisation record verifies and its immutable deployment-verification record reports success.

The rollback workflow is implemented in `.github/workflows/rollback-production.yml`, but it must receive Worf's independent review and pass a demonstrated rehearsal before the first production release. Until then, **production remains blocked**.

### Rollback procedure

1. Identify the exact Pages bundle release ID, its linked release-authorisation record release ID, and its linked deployment-verification record release ID.
2. Confirm the deployment-verification record reports success and that all three releases are immutable.
3. In **air-office/office → Actions → Roll back production Pages release → Run workflow**, enter those three release IDs and a clear reason.
4. Approve the `production-prepare` gate. The workflow re-fetches and verifies the bundle, manifest, attestations and both prior audit records. It refuses bundles without a successful prior deployment-verification record.
5. Review the rollback candidate summary, including the restored release, source commit, digests, prior records and reason.
6. Approve the `production` gate. This is a new decision; the original publication approval is not reused.
7. The workflow deploys the exact retained bundle without rebuilding, verifies the live site, and creates new immutable rollback authorisation and deployment-verification records.

## 5. Known platform limitation and browser-origin checks

GitHub Pages does not provide arbitrary response-header configuration for this deployment. The application must retain its documented browser-origin compensating controls and meta CSP, and the live origin must be tested. A meta CSP cannot replace response-header-only protections such as `frame-ancestors`; do not claim that it does.

Before the first production release, perform and record these browser checks on the real production origin:

- **Top-level-only guard:** embed the production URL in a test page, including an iframe with a restrictive sandbox. Confirm the app attempts to escape framing and, if navigation is blocked, replaces the application UI with a non-interactive warning before any local-folder operation can initialise. This is a compensating control, not an equivalent to `frame-ancestors`.
- **diagrams.net exception:** confirm the editor is loaded only in the cross-origin iframe at `https://embed.diagrams.net`, with sandbox `allow-scripts allow-same-origin allow-forms`. Confirm the parent validates both message origin and source and rejects oversized/non-string payloads. Exercise load, save, export and close. Do not grant top navigation, popups or downloads to make the integration work without a separately reviewed need.
- **Consent and data flow:** confirm diagram content is not sent to diagrams.net before the explicit consent prompt is accepted, and that the UI makes the third-party data transfer clear.
- **Local-folder resource limits:** verify the versioned limits (depth 32, 10,000 entries, 25 MiB per file) fail clearly and do not present a partial workspace when exceeded. Run the provider and frame-guard automated tests against the exact source commit being released.
- **Content rendering:** verify Markdown preview sanitisation and confirm imported SVG is displayed only as an image, never injected as inline markup.

The diagrams.net iframe is an explicit third-party executable-content exception in a separate origin; it is not a third-party script loaded into the Office Suite origin. Retain that distinction in security documentation and release evidence.
