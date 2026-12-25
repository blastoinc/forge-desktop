# BlastoSpec enforcement

`spec/service.blastospec` is the version 5 service contract for `blastoinc/app-quick-desktop`. It consumes `core.jobs.v1`, `core.sso.v1` and `core.github.v1`. Update it with changes to the product and keep the pull request checklist current.

Run `python3 scripts/blastospec_coverage.py` from the repository root. Both local checks and the GitHub coverage workflow read `blastospec.enforcement.json`. Each check accepts `off`, `warn` or `required`. Required findings fail the check. Set the corresponding GitHub Actions variable to override the file.

| Check | Default | Override | Purpose |
| --- | --- | --- | --- |
| `coverage_check` | required | `BLASTOSPEC_COVERAGE_CHECK` | Find unlisted Core routes, screens and CLI commands |
| `require_spec` | required | `BLASTOSPEC_REQUIRE_SPEC` | Check the service identity, spec file and contributor guide references |
| `cross_repo` | warn | `BLASTOSPEC_CROSS_REPO` | Compare consumed endpoints to adjacent service specs when available |
| `scheduled_review` | warn | `BLASTOSPEC_SCHEDULED_REVIEW` | Report drift for the Core review task |
| `pr_reminder` | required | `BLASTOSPEC_PR_REMINDER` | Require the BlastoSpec checklist in the pull request template |

The coverage scan also reads `.blasto` source. It finds routes in `@GET("/...")` style decorators, `match` arms, `==` and `===` comparisons, `startsWith` prefixes, `"METHOD /path"` strings and client calls, plus CLI help lines and files named as screens, pages or views. A prefix is covered when the BlastoSpec lists a path below it. Plain path strings count only under `/api/` and `/v1/` or when they are Core SSO paths. Comments and inline `test(...)` lines are ignored.

Pass `--repos DIR` or set `BLASTOSPEC_REPOS_DIR` to the parent of a sibling `core` checkout. Without it, the local scan reports a skipped cross-repo comparison. Use `--json` for structured results or `--report FILE` to save Markdown.

The Blasto compiler repository provides a separate v5 contract checker. With sibling checkouts of blasto and core, run the following check.

```sh
node ../blasto/spec/contracts.mjs check spec/service.blastospec ../core/spec/service.blastospec --strict-all
```

Use `python3 scripts/blastospec_review.py --dry-run` to preview scheduled review findings locally. The scheduled task can open a review pull request when drift and provider credentials are present. It never merges.
