# Contributing

This repository holds the 6529 backend and the API at api.6529.io. Agents and
automated coding tools also follow [AGENTS.md](AGENTS.md).

## Contributing inference

Before you start, check the [help wanted
issues](https://github.com/6529-Collections/6529seize-backend/labels/help%20wanted). If
you contribute from outside the team, claim an available issue with that label before
preparing a pull request. Start with
[`src/api-serverless/src/profiles/profile-nic-activity-cursor.test.ts`](src/api-serverless/src/profiles/profile-nic-activity-cursor.test.ts).

### Check pagination when activity timestamps match

Construct a fictional activity list with two entries at the same time. Put the page
boundary between them. Predict the order from the documented sort fields, then compare
the IDs from a single page with the combined IDs from smaller pages.

Vary only the page size and the number of ties. If an entry repeats or disappears, share
the smallest fixture and the cursor sequence that reproduces it. Keep live accounts and
database snapshots out of the test.

You can give an AI agent this starting prompt.

> Check whether a reader sees each activity exactly once across pages. Identify the
> relevant source and one counterexample to try. Give me a plan, the expected result and
> what remains unverified. Use only public material. Do not post, push or take any live
> action.

Check each suggestion yourself. Share one reproducible example with the revision you
checked and what you ruled out. Combine duplicate findings before submitting a report.
Use [SECURITY.md](SECURITY.md) for sensitive reports.

## Reporting bugs and ideas

Report bugs, feature ideas and documentation problems as
[issues](https://github.com/6529-Collections/6529seize-backend/issues/new/choose).
The forms ask for what a maintainer needs to reproduce a bug.

- Search the open and closed issues first. If the bug is already there, add a
  thumbs-up, or a comment with details the issue lacks.
- Report one bug per issue.
- Report only bugs you have seen happen yourself. A report written with an AI
  tool is welcome when you have reproduced the bug and checked every step and
  detail in it. Do not file unverified findings from an AI or automated audit
  of the code, alone or in bulk.
- Do not post seed phrases, private keys, signatures, tokens, private messages
  or other people's personal data. Remove Authorization headers and cookies
  from requests before you paste them.
- Report security problems privately, as [SECURITY.md](SECURITY.md)
  describes, never in a public issue.
- Not on GitHub? Post in the
  [6529 Tech Feedback wave](https://6529.io/waves/e933d8d6-0c78-4e8f-aa12-f67d8c11b4dc)
  on 6529.io.

Problems you see on the 6529.io website belong in
[6529seize-frontend](https://github.com/6529-Collections/6529seize-frontend/issues/new/choose).
Maintainers move issues between repositories.

## Pull requests from outside the team

For now, maintainers accept pull requests from outside the team only for
issues labelled
[`help wanted`](https://github.com/6529-Collections/6529seize-backend/labels/help%20wanted).

1. Comment on the issue to claim it before you start, and check that nobody
   else has claimed it.
2. Sign off every commit (see [Sign your work](#sign-your-work)).
3. Add or update tests that cover the change. Run `6529 run lint` and
   `6529 run test` before you push. The [README](README.md) explains how to
   set up the `6529` command.

## Sign your work

This repository uses the
[Developer Certificate of Origin](https://developercertificate.org/) (DCO).
Signing off a commit states that you wrote it, or otherwise have the right to
submit it under the repository's license.

Check that Git has your name and email, then commit with `-s`, which adds a
`Signed-off-by:` line:

```bash
git config --get user.name
git config --get user.email
git commit -s -m "area: what changed"
```

Do not add a `Signed-off-by:` line for another person.
