# Security policy

## Report a vulnerability

Report a suspected vulnerability privately, never in a public issue, pull
request, discussion or wave. That covers leaked secrets, ways around sign-in,
ways to read or change another user's data, and weaknesses in minting,
payments or signing.

- GitHub's private vulnerability reporting: open
  [Report a vulnerability](https://github.com/6529-Collections/6529seize-backend/security/advisories/new),
  or go to the repository's **Security** tab and select **Report a
  vulnerability**. Only you and the repository's maintainers see the report
  until they publish an advisory.
- If the form does not open, send a direct message to the owner,
  `@punk6529`, on 6529.io.

Include what a maintainer needs to reproduce and assess the problem:

- the affected endpoint and request;
- the account, wallet or permission state it needs;
- what an attacker can do with it;
- steps to reproduce.

Test against your own accounts, wallets and data only. Do not read, change or
delete other people's data, and stop once you have shown the problem. Never
send a real API key, token or password in a report.

## Supported versions

Security fixes go to the `main` branch.
