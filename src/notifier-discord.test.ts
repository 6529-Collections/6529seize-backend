import { sendDiscordUpdate } from './notifier-discord';

const endpoint = 'https://notifier.example.test/events';
const previous = process.env.DISABLE_DISCORD_NOTIFICATIONS;

afterEach(() => {
  jest.restoreAllMocks();
  if (previous === undefined) {
    delete process.env.DISABLE_DISCORD_NOTIFICATIONS;
  } else {
    process.env.DISABLE_DISCORD_NOTIFICATIONS = previous;
  }
});

it('posts the JSON body once and releases the response stream', async () => {
  const response = new Response('accepted');
  const send = jest.spyOn(globalThis, 'fetch').mockResolvedValue(response);
  process.env.DISABLE_DISCORD_NOTIFICATIONS = 'false';
  await sendDiscordUpdate(endpoint, 'ready', 'test');
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'ready' })
  });
  expect(response.bodyUsed).toBe(true);
});

it('accepts an empty webhook response for a structured message', async () => {
  const send = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 204 }));
  process.env.DISABLE_DISCORD_NOTIFICATIONS = 'false';
  await sendDiscordUpdate(endpoint, 'ready', 'test', 'success');
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      embeds: [{ color: 65280, description: 'ready', title: 'test' }]
    })
  });
});

it('skips delivery when disabled or missing an endpoint', async () => {
  const send = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected request'));
  process.env.DISABLE_DISCORD_NOTIFICATIONS = 'true';
  await sendDiscordUpdate(endpoint, 'skip', 'test');
  process.env.DISABLE_DISCORD_NOTIFICATIONS = 'false';
  await sendDiscordUpdate('', 'skip', 'test');
  expect(send).not.toHaveBeenCalled();
});

it('keeps a failed delivery from rejecting the caller', async () => {
  const send = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Delivery unavailable'));
  process.env.DISABLE_DISCORD_NOTIFICATIONS = 'false';
  await expect(
    sendDiscordUpdate(endpoint, 'ready', 'test')
  ).resolves.toBeUndefined();
  expect(send).toHaveBeenCalledTimes(1);
});
