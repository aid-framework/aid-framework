---
description: "Running aid fleet across several projects and their customers with one portfolio manifest."
---

# Running a portfolio across projects

`aid fleet` reports the customers of one directory by discovering overlays. When a practice
runs several solutions, a single repository normally holds more than one base spec, and the
question is no longer only "which customers exist?" but "which projects exist, who owns
each one, and is every customer's resolved spec still current?"

`aid fleet --portfolio aid.portfolio.yaml` reads one manifest and reports one row per
project x customer. It still re-runs every gate and every overlay check; the manifest
supplies structure, never a cached verdict. There is no database and no service to keep
running.

## The manifest

```yaml
version: 1
name: acme-practice
artifacts: artifacts

projects:
  - id: support
    base: projects/support/app/app.spec.yaml
    owner: platform-support
    criticality: high
    lifecycle: operate
    overlays:
      - projects/support/customers/acme-eu.yaml
      - projects/support/customers/globex.yaml
  - id: claims
    base: projects/claims/app/app.spec.yaml
    owner: platform-claims
    criticality: critical
    lifecycle: operate
    overlays:
      - projects/claims/customers/contoso-us.yaml
```

| Field | Required | Meaning |
| --- | --- | --- |
| `version` | yes | Must be `1`; it reserves the shape for a future format change |
| `name` | no | A label for the report heading |
| `artifacts` | no | Root for report artifacts, joined as `<artifacts>/<project>/<customer>/` |
| `projects[].id` | yes | A slug matching `^[a-z][a-z0-9_-]{0,63}$`, unique in the manifest |
| `projects[].base` | yes | The project's base spec, relative to the manifest file |
| `projects[].owner` | no | The accountable team. Falls back to `project.owner` in the resolved spec |
| `projects[].criticality` | no | `low`, `medium`, `high` or `critical` |
| `projects[].lifecycle` | no | `build`, `pilot`, `operate` (default) or `retired` |
| `projects[].packs` | no | Path to the project's pack lockfile; see [Reusable accelerator packs](./packs.md) |
| `packLibrary` | no | Pack library root, relative to the manifest file; defaults to `packs` |
| `projects[].overlays` | yes | Non-empty list of customer overlays, relative to the manifest file |

Paths are relative to the manifest's own directory, the same rule an overlay's `base`
uses. A typo in a key is refused rather than ignored, so the manifest cannot quietly
mean less than it says.

## What the report checks

For every overlay the manifest names, `aid fleet --portfolio` resolves it through the same
overlay gate as `aid resolve`, then checks the portfolio rules:

- **Base agreement.** The overlay's `base`, resolved from the overlay file, must be the
  project's declared `base` (`cli/portfolio-base-mismatch`).
- **Committed artifact.** When resolution produces a spec, the file at the derived
  `<overlay>.spec.yaml` path must exist and match byte for byte
  (`cli/portfolio-resolved-outdated`). The hint names the `aid resolve ... --out ...`
  command that fixes it.
- **Owner.** An active project and customer must have an owner on the manifest project or
  in the resolved spec (`cli/portfolio-owner-missing`). A `retired` project is exempt.
- **Packs.** When the project names a pack lockfile, its pins must be current against the
  library (`cli/portfolio-packs-stale`). The `packs` column and JSON field report the
  lockfile state and what a newer pack would tighten; see [Reusable accelerator
  packs](./packs.md).

The command exits `0` when every row is `ok`, and `1` when any row is refused or has a
policy issue. The JSON report carries the same rows under `customers`, a `projects` summary,
and the usual `diagnostics` array; each row includes `codes`, `policy`, `resolved.state`
(`current`, `outdated`, `missing` or `not-applicable`) and `measured`.

## Joining measured artifacts

When the manifest names `artifacts`, each row also looks in
`<artifacts>/<project>/<customer>/` for the `*.jsonl` traces and `*.baseline.json` files
that `aid report` reads. Cost, p95 latency, errors and recorded baselines appear beside the
gate status in the text table and under `measured` in JSON.

A row with no directory shows a dash, not a zero: "nothing was measured" and "measured
zero" are different answers. The manifest root can be a CI artifact download, so the same
command works on a laptop and in a nightly job.

## What this is not

No hosted portfolio service, no customer registry and no cross-repo API. The manifest is a
file in git, the report is a command, and the policy is the exit code.

Read next: [Delivering to many customers](./delivery.md) for one base and its overlays, or
[One report across every customer deployment](../walkthroughs/fleet-report.md) for the
report artifact layout.
