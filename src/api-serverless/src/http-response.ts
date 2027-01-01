// Unread fetch bodies can otherwise hold connections open until GC.
// Cleanup must not change a successful write or hide the original error.
export async function discardResponseBody(response: Response): Promise<void> {
  if (response.body && !response.bodyUsed) {
    await response.body.cancel().catch(() => undefined);
  }
}
