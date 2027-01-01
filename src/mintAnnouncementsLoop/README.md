# Mint Announcements Loop

This loop posts automated mint-status messages to configured wave(s).

## Scheduler

The scheduler checks every five minutes in UTC on Monday, Wednesday and Friday from 15:00 through 23:55 and on Tuesday, Thursday and Saturday from 00:00 through 16:55. The mint window comes from the [shared calendar](../../docs/shared-memes-calendar.md). The loop checks for sellouts from Phase 0 until 30 minutes after close.

From January 2027 the phase announcements run at 15:40, 16:30, 17:00 and 17:30 UTC. The one-hour reminder runs the next day at 14:40 UTC. Closing time is 15:40 UTC. Each phase and reminder has a five-minute acceptance window.

## Sellout verification

The first check that confirms the cap was reached posts a single sellout message. Elapsed time runs from scheduled Phase 0 to the indexed mint block timestamp. The service checks up to four recent distinct mint blocks in case another transfer follows the final claim. The previous block must show the same positive cap with editions remaining, and the mint block must show a full claim. This prevents an administrative cap reduction from triggering the announcement. A full claim without confirmation waits for indexing until 20 minutes after close, then falls back to the ordinary closing message.

## One-Time Markers (Per Meme Token)

Done markers are stored by token id:

- `mint_announcements_done_meme_tokens` (sellout announced)
- `public_phase_ending_soon_announcements_done_meme_tokens` (1-hour reminder sent)
- `mint_end_announcements_done_meme_tokens` (mint-end sent)

## Sample Outputs

Assume meme `#467` named `Liberate Art`, card URL `https://6529.io/the-memes/467`.

### 1) Phase Start Run (not sold out)

Example at Phase 0 start:

```text
Meme #467 - Liberate Art

https://6529.io/the-memes/467

Phase 0 is Live!
Edition Size: 328
Remaining: 174

Minting for this phase closes at 16:20 UTC
```

Phase 1/2/Public use the same format with their phase name and close time.

### 2) Confirmed sellout

When a mint fills the edition:

```text
Meme #467 - Liberate Art

https://6529.io/the-memes/467

Minted out!
Edition Size: 328
Time from Phase 0: 2h 2m 3s
Artist: Example
GG @[artist_handle] and all the minters :sgt_pinched_fingers:
```

After this posts, the same transaction records the sellout marker. Further phases, the reminder and the scheduled close are skipped.

### 3) Public Phase Ends in 1 Hour (Tue/Thu/Sat 14:40 UTC)

If not sold out:

```text
Meme #467 - Liberate Art

https://6529.io/the-memes/467

Public Phase ends in 1 hour!
Edition Size: 328
Remaining: 174

Minting closes at 15:40 UTC
```

A confirmed sellout replaces the reminder.

### 4) Mint End (Tue/Thu/Sat 15:40 UTC)

```text
Meme #467 - Liberate Art

https://6529.io/the-memes/467

Minting Completed
Closing Edition Size: 328
```

After this posts, mint-end done marker is written and later mint-end runs for the same token are skipped.

## Typical Sequence

### Case A: Not sold out early

1. Mon/Wed/Fri phase starts post live messages.
2. Tue/Thu/Sat 14:40 UTC reminder posts "ends in 1 hour" (once).
3. Tue/Thu/Sat 15:40 UTC mint-end posts closing edition size (once).

### Case B: Sold out during minting

One confirmed sellout replaces all remaining scheduled messages.
