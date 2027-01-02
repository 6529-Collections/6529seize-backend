# Post-quantum signatures for events and records

## Status and scope

This draft defines a qualification profile for social events, automated bot writes and signed records. The reference verifier lives in [event-cosignature.ts](../src/api-serverless/src/device-signing/event-cosignature.ts). No public writer or reader accepts the profile yet. Chat device approval authenticates chat devices only. It gives no authority to sign social events, operate a bot, recover a wallet or move assets.

## Existing identities and event IDs

Retain the original event, grant, Ed25519 signature and event ID. A drop ID depends on the event ID. Replacing it would change references and relay replay. Reconstruct the event ID from the canonical body and the existing signed fields. Check the original grant, profile binding, scope, sequence, time and revocation rules. Match the event’s device key and authorization reference to that grant.

Use a separate trusted binding for the ML-DSA-65 public key. The binding must cover the network, principal, purpose, grant ID, Ed25519 device key, algorithm, PQ public key, validity interval and revision. The verifier receives a binding resolved from independently authenticated history. Never allow a submitted proof to select the required policy or supply a trusted key. Never use a chat key for this purpose.

An enrolled principal authorizes a new operational key through an independent PQ authority. A wallet alone cannot remove or replace a committed binding. Require proof of possession before activation. Preserve effective revisions, expiry and revocation boundaries. A rotated key cannot attest to earlier activity. The registration protocol, key custody and revision ordering require review before activation.

## Version 1 encoding

Sign the following concatenation with pure ML-DSA-65 from [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final), using the empty context. Byte offsets start at zero. Decode identifiers from lowercase hex before concatenating. No JSON serialization, prehash, length fields or trailing bytes enter the message.

| Offset | Bytes | Contents |
|---|---|---|
| 0 | 20 | ASCII `6529 signed event v1` |
| 20 | 1 | Zero byte |
| 21 | 1 | Purpose. Social events use 1, bot events use 2 and signed records use 3. |
| 22 | 32 | Grant ID from the authorization reference |
| 54 | 32 | Ed25519 device public key |
| 86 | 32 | Recomputed event ID |
| 118 | 64 | Original Ed25519 signature over the raw event ID |

The detached proof contains version 1, algorithm `ML-DSA-65` and a 3,309-byte signature. The bound public key is 1,952 bytes. The in-memory reference verifier takes byte arrays. Define wire encoding, storage and payload limits before exposing an API. Keep the current strict envelope schemas until all consumers agree on that encoding.

## Migration and release checks

1. Publish shared fixtures and establish byte-for-byte parity across the API, browser, Classic, bot signer, record reader and relay replay. Exercise each purpose, wrong grants, missing proofs, changed keys and changed payloads.
2. Validate a separate signing provider for automated writers. Confirm support for the exact signing mode with a public test fixture. Keep private key operations inside the approved provider. Verify each returned signature locally before publication.
3. Add authenticated binding history, a durable activation revision per principal and scope, and a reviewed recovery procedure. Validate fresh installs, revocation, rotation, lost devices and disconnected readers.
4. Deploy readers and storage first. Observe compatibility in staging using synthetic accounts. Measure bytes, latency, retries and rejection counts without storing message contents or identifiers in telemetry.
5. Require both signatures for activated writes. Reject absent or malformed proofs, unknown versions, unresolved bindings and unavailable verification. Keep the requirement in force during rollback. Pause affected writes if an older writer cannot enforce it.
6. Verify historical events under the policy in force at their authenticated inclusion point. Preserve legacy provenance explicitly. A client-supplied timestamp alone cannot establish a historical exception. A later archive signature attests to a snapshot and cannot retroactively certify original authorship.

## Qualification evidence

The [reference tests](../src/api-serverless/src/device-signing/event-cosignature.test.ts) exercise the signing bytes and signature checks. They do not establish production enrollment, cloud key support or replay policy. Activation requires independent review and explicit rollout approval.
