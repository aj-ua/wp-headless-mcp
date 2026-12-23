import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { createSetupHelpServer } from '../src/tools/setup-help.js';

async function connect(retry: () => Promise<unknown>): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createSetupHelpServer('1.2.3', new Error('Wrong login.'), retry).connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  return client;
}

async function setupHelp(client: Client): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name: 'setup_help', arguments: {} });
  return JSON.parse((result.content as { text: string }[])[0]!.text) as Record<string, unknown>;
}

describe('setup help server', () => {
  it('offers one tool and states the problem in its instructions', async () => {
    const client = await connect(() => Promise.reject(new Error('Still wrong.')));
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['setup_help']);
    expect(client.getInstructions()).toContain('Wrong login.');
    expect(await setupHelp(client)).toMatchObject({ connected: false, problem: 'Still wrong.' });
  });

  it('asks for a restart once the connection works', async () => {
    const data = await setupHelp(await connect(() => Promise.resolve()));
    expect(data.connected).toBe(true);
    expect(data.next_step).toContain('Restart');
  });
});
