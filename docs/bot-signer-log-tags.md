# Bot signer log tags

The in-process bots (help6529, subs6529, 6529Deployer) sign their drops with
device keys held in AWS KMS (`src/api-serverless/src/device-signing/`). Their
log lines start with fixed tags. 6529-infra's `Bots-SignerLogAlarms` metric
filters match on these tags by substring, in the log groups of the functions
that post as bots. **Changing a tag's text, or putting an alarm tag on a
routine line, changes what pages someone.** Update the filters in the same
release as any change here.

A "listed bot" is a profile in `WAVES_BOT_SIGNER_PROFILE_IDS`, with
`WAVES_BOT_SIGNER_ROLE_ARN` and `WAVES_BOT_SIGNER_PARAMETER_PATH` set.

## Alarm tags

| Tag | Level | Fires |
| --- | --- | --- |
| `[BOT SIGNER RECORDS NOT READ]` | warn | Reading the signer records failed or took over 3 s (AssumeRole, `GetParametersByPath`, more than 10 pages, or the KMS module did not load), and a write waited on it or no key is at hand. At most once a minute per process while it lasts. |
| `[BOT DEVICE KEY LEFT OUT]` | error | A listed bot's record or key does not hold together: bad JSON, an alias or foreign-account ARN, a grant check or relay rule failing, a key of the wrong spec or usage, a key that is not the grant's device key, or a public key that could not be read twice in a row. Once per record value and problem. Also legacy seed entries that do not hold together. |
| `[BOT DROP WRITTEN UNSIGNED]` | warn | A key was found, but signing or the signed-write checks failed before the write, so it went out unsigned. Every such write. Its once-per-process form "a bot write ran inside a caller's transaction" is excluded from the alarm by its text ("inside a caller"); keep that wording. |
| `[BOT DROPS UNSIGNED]` | warn | A listed bot's drop went out unsigned, with the reason. Every such write, whatever the reason (also logged next to `[BOT DROP WRITTEN UNSIGNED]`). The `[WALLET <address>]` form: a bot wallet's profile could not be read while bots are listed. |
| `[BOT DEVICE GRANT EXPIRING]` | warn | A grant expires within 30 days. Once per grant and UTC day. |
| `[BOT SIGNER SETTINGS UNUSABLE]` | error | The signer settings are partial or malformed: one of role and path set, an ARN that is no ARN, accounts that differ, no profile id listed, or entries that are no profile id (a UUID). Once per settings value. |

## Not alarm tags

| Tag | Level | Fires |
| --- | --- | --- |
| `[BOT SIGNER OFF]` | warn | Routine: a drop goes out unsigned by design (no KMS settings, the legacy seed path, a profile that is not listed, no bot profile). Once per topic. |
| `[BOT SIGNER RECORD MISMATCH]` | warn | A listed profile has no record under the path, or a record under the path belongs to a profile that is not listed. Once per profile per process. The listed bot's writes still log `[BOT DROPS UNSIGNED]`. |
| `[BOT DEVICE KEY NOT CHECKED]` | warn | A key's public key could not be read once (KMS may have been unavailable); tried again in a minute, and `[BOT DEVICE KEY LEFT OUT]` if it fails again. Once per profile. |
| `[BOT DEVICE KEYS IGNORED]` | warn | The legacy `WAVES_BOT_DEVICE_KEYS` is set next to the KMS settings. Once. |
| `[BOT DROP LEFT UNSIGNED]` | warn | Signing a committed drop threw (not reached today; a listed bot also logs `[BOT DROPS UNSIGNED]`). |
| `Bot signer records not refreshed:` | info | A background read failed while keys read before still sign. |

No line carries key material, credentials or a record's value.
